import { mkdir, mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { NotifyError, type Notifier } from '../src/notify.js';
import { MAX_DOUBTFUL_ATTEMPTS, OutboxNotifier } from '../src/outbox.js';

class Channel implements Notifier {
  readonly delivered: string[] = [];
  /** What the channel answers to the next attempts; empty means it accepts. */
  failures: Error[] = [];
  attempts = 0;
  async notify() {
    throw new Error('the outbox formats the summary itself');
  }
  async message(text: string) {
    this.attempts++;
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.delivered.push(text);
  }
}

let dir: string;
let channel: Channel;
let clock: number;
let outbox: OutboxNotifier;

const list = (name: string) => readdir(join(dir, name)).catch(() => [] as string[]);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ega-outbox-'));
  channel = new Channel();
  clock = Date.parse('2026-01-10T12:00:00Z');
  outbox = new OutboxNotifier(channel, dir, () => new Date(clock));
});

describe('OutboxNotifier', () => {
  it('delivers right away and leaves nothing on disk', async () => {
    await outbox.message('um');
    expect(channel.delivered).toEqual(['um']);
    expect(await list('pending')).toEqual([]);
  });

  it('keeps what the channel did not confirm and sends it later, in order', async () => {
    channel.failures = [new Error('fetch failed')];
    await outbox.message('um');
    channel.failures = [new Error('fetch failed')];
    await outbox.message('dois');
    expect(channel.delivered).toEqual([]);
    expect(await list('pending')).toHaveLength(2);

    expect(await outbox.flush()).toEqual({ sent: 2, rejected: 0, waiting: 0 });
    expect(channel.delivered).toEqual(['um', 'dois']);
    expect(await list('pending')).toEqual([]);
  });

  it('survives a restart: a new instance finds the queue', async () => {
    channel.failures = [new Error('down')];
    await outbox.message('um');
    await new OutboxNotifier(channel, dir, () => new Date(clock)).flush();
    expect(channel.delivered).toEqual(['um']);
  });

  it('sets aside a message refused for good, without blocking the next ones', async () => {
    channel.failures = [new NotifyError('responded 400', true)];
    await outbox.message('recusada');
    await outbox.message('boa');
    expect(channel.delivered).toEqual(['boa']);
    expect(await list('pending')).toEqual([]);
    expect(await list('rejected')).toHaveLength(1);
  });

  it('waits as long as a rate limit asked before trying again', async () => {
    channel.failures = [new NotifyError('responded 429', false, 30_000)];
    await outbox.message('um');
    const before = channel.attempts;

    clock += 10_000;
    expect(await outbox.flush()).toMatchObject({ sent: 0, waiting: 1 });
    expect(channel.attempts).toBe(before);

    clock += 25_000;
    expect(await outbox.flush()).toMatchObject({ sent: 1, waiting: 0 });
  });

  it('stops waiting on a message refused again and again for no known reason', async () => {
    channel.failures = Array.from({ length: MAX_DOUBTFUL_ATTEMPTS }, () => new NotifyError('responded 400', false, undefined, true));
    await outbox.message('estranha');
    for (let i = 1; i < MAX_DOUBTFUL_ATTEMPTS; i++) await outbox.flush();
    expect(await list('rejected')).toHaveLength(1);
    await outbox.message('boa');
    expect(channel.delivered).toEqual(['boa']);
  });

  it('keeps retrying, without limit, what is the channel\'s problem and not the message\'s', async () => {
    channel.failures = Array.from({ length: 20 }, () => new NotifyError('responded 401', false));
    await outbox.message('um');
    for (let i = 0; i < 19; i++) await outbox.flush();
    expect(await list('rejected')).toEqual([]);
    expect(await list('pending')).toHaveLength(1);
  });

  it('sets aside an unreadable queue file and removes stale temp files', async () => {
    await mkdir(join(dir, 'pending'), { recursive: true });
    await writeFile(join(dir, 'pending', '000-broken.json'), '{not json');
    const temp = join(dir, 'pending', '001-x.json.tmp');
    await writeFile(temp, '{}');
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(temp, old, old);

    expect(await outbox.flush()).toMatchObject({ rejected: 1 });
    expect(await list('pending')).toEqual([]);
    expect(await list('rejected')).toEqual(['000-broken.json']);
  });

  it('never throws for a delivery problem', async () => {
    channel.failures = [new NotifyError('responded 401', false)];
    await expect(outbox.message('um')).resolves.toBeUndefined();
    expect(await list('pending')).toHaveLength(1);
  });
});
