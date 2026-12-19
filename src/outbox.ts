import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { formatSummary, NotifyError, type Notifier, type RunSummary } from './notify.js';

const itemSchema = z.object({
  text: z.string(),
  createdAt: z.string(),
  /** Set when the channel asked to wait (rate limit). */
  notBefore: z.string().optional(),
  lastError: z.string().optional(),
});

type Item = z.infer<typeof itemSchema>;

export interface FlushReport {
  sent: number;
  rejected: number;
  waiting: number;
}

/**
 * Makes a notifier durable. A message the channel did not confirm is kept on disk and sent
 * again on the next poll, in order; a message the channel refuses for good is set aside in
 * `rejected/`, so it neither blocks the queue nor disappears.
 */
export class OutboxNotifier implements Notifier {
  private readonly pendingDir: string;
  private readonly rejectedDir: string;
  private counter = 0;

  constructor(
    private readonly inner: Notifier,
    dir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly log: (message: string) => void = () => undefined,
  ) {
    this.pendingDir = join(dir, 'pending');
    this.rejectedDir = join(dir, 'rejected');
  }

  async notify(summary: RunSummary): Promise<void> {
    await this.message(formatSummary(summary));
  }

  /** Never throws for a delivery problem: the message is either sent, queued or set aside. */
  async message(text: string): Promise<void> {
    await this.enqueue({ text, createdAt: this.now().toISOString() });
    await this.flush();
  }

  /** Sends what is waiting, oldest first, and stops at the first message the channel does not take. */
  async flush(): Promise<FlushReport> {
    const report: FlushReport = { sent: 0, rejected: 0, waiting: 0 };
    const files = await this.pending();
    for (const [index, file] of files.entries()) {
      const path = join(this.pendingDir, file);
      const item = await this.read(path);
      if (!item) {
        await this.setAside(file, 'unreadable queue file');
        report.rejected++;
        continue;
      }
      if (item.notBefore && Date.parse(item.notBefore) > this.now().getTime()) {
        report.waiting = files.length - index;
        break;
      }
      try {
        await this.inner.message(item.text);
        await rm(path, { force: true });
        report.sent++;
      } catch (error) {
        const reason = (error as Error).message;
        if (error instanceof NotifyError && error.permanent) {
          await this.setAside(file, reason);
          report.rejected++;
          continue;
        }
        const retryAfterMs = error instanceof NotifyError ? error.retryAfterMs : undefined;
        await this.write(path, {
          ...item,
          lastError: reason,
          ...(retryAfterMs ? { notBefore: new Date(this.now().getTime() + retryAfterMs).toISOString() } : {}),
        });
        this.log(`notification kept for the next poll: ${reason}`);
        report.waiting = files.length - index;
        break;
      }
    }
    return report;
  }

  private async pending(): Promise<string[]> {
    const names = await readdir(this.pendingDir).catch(() => [] as string[]);
    return names.filter((name) => name.endsWith('.json')).sort();
  }

  private async enqueue(item: Item): Promise<void> {
    await mkdir(this.pendingDir, { recursive: true, mode: 0o700 });
    // Sorting by name is sorting by arrival, also within the same millisecond.
    const stamp = String(this.now().getTime()).padStart(15, '0');
    const name = `${stamp}-${String(this.counter++).padStart(6, '0')}-${randomBytes(4).toString('hex')}.json`;
    await this.write(join(this.pendingDir, name), item);
  }

  private async read(path: string): Promise<Item | undefined> {
    try {
      const parsed = itemSchema.safeParse(JSON.parse(await readFile(path, 'utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  private async write(path: string, item: Item): Promise<void> {
    const temp = `${path}.tmp`;
    await writeFile(temp, `${JSON.stringify(item)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, path);
  }

  private async setAside(file: string, reason: string): Promise<void> {
    await mkdir(this.rejectedDir, { recursive: true, mode: 0o700 });
    await rename(join(this.pendingDir, file), join(this.rejectedDir, file));
    this.log(`notification refused for good and set aside (${file}): ${reason}`);
  }
}
