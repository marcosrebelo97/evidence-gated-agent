import { describe, expect, it, vi } from 'vitest';
import { ConsoleNotifier, formatSummary, NotifyError, TelegramNotifier, truncate, type RunSummary } from '../src/notify.js';

const summary: RunSummary = {
  id: 'REQ-2',
  title: 'Ajustar relatório',
  requestedBy: 'ana',
  outcome: 'blocked',
  branch: 'agent/REQ-2-ajustar-relatorio',
  reasons: ['agent blocked: the request needs clarification'],
  attention: [],
  report: '1. Qual relatório?\n2. Qual coluna?',
  costUsd: 0.04,
  durationMs: 34_000,
};

describe('formatSummary', () => {
  it('leads with the outcome and carries the questions to the requester', () => {
    const text = formatSummary(summary);
    expect(text.split('\n')[0]).toBe('❓ Bloqueado: a solicitação precisa de esclarecimento — REQ-2');
    expect(text).toContain('custo do agente: US$ 0.04');
    expect(text).toContain('1. Qual relatório?');
  });

  it('flags files that define gates or agents to the reviewer', () => {
    const text = formatSummary({ ...summary, outcome: 'published', commit: 'abcdef1234567890', attention: ['package.json'] });
    expect(text).toContain('Branch: agent/REQ-2-ajustar-relatorio @ abcdef1234');
    expect(text).toContain('⚠️ Atenção do revisor');
    expect(text).toContain('package.json');
  });

  it('lists every deleted file for the reviewer', () => {
    const text = formatSummary({ ...summary, outcome: 'published', deletedFiles: ['src/a.ts', 'src/b.ts'] });
    expect(text).toContain('🗑️ Arquivos removidos (2): src/a.ts, src/b.ts');
  });

  it('puts reasons and removed tests first, and caps long lists so nothing important is cut', () => {
    const many = Array.from({ length: 300 }, (_, i) => `src/moved/file-${i}.ts → lixo/file-${i}.ts`);
    const text = formatSummary({ ...summary, outcome: 'published', movedFiles: many, removedTests: ['test/a.test.ts'], reasons: ['x'] });
    expect(text.indexOf('Testes removidos')).toBeLessThan(text.indexOf('Arquivos movidos'));
    expect(text.indexOf('Motivos')).toBeLessThan(text.indexOf('Testes removidos'));
    expect(text).toContain('… e mais 280 (lista completa no evidence.json)');
    expect(text.length).toBeLessThan(4_096);
  });

  it('warns the reviewer about edited test files', () => {
    const text = formatSummary({ ...summary, outcome: 'published', modifiedTests: ['test/a.test.ts'] });
    expect(text).toContain('✏️ Testes existentes alterados (confira se ainda testam o mesmo): test/a.test.ts');
  });

  it('lists every moved file for the reviewer', () => {
    const text = formatSummary({ ...summary, outcome: 'published', movedFiles: ['src/a.ts → lixo/a.ts'] });
    expect(text).toContain('↪️ Arquivos movidos (1): src/a.ts → lixo/a.ts');
  });

  it('warns the reviewer about removed test files', () => {
    const text = formatSummary({ ...summary, outcome: 'published', removedTests: ['test/a.test.ts'] });
    expect(text).toContain('⚠️ Testes removidos: os gates não cobrem o que deixou de rodar: test/a.test.ts');
  });

  it('omits empty sections', () => {
    const text = formatSummary({ ...summary, outcome: 'published', reasons: [], report: '', costUsd: undefined });
    expect(text).not.toContain('Motivos');
    expect(text).not.toContain('Relatório');
    expect(text).not.toContain('custo');
  });
});

describe('truncate', () => {
  it('respects the limit', () => {
    expect(truncate('x'.repeat(5000), 4096).length).toBeLessThanOrEqual(4096);
    expect(truncate('short', 4096)).toBe('short');
  });
});

describe('ConsoleNotifier', () => {
  it('writes the formatted summary', async () => {
    const write = vi.fn();
    await new ConsoleNotifier(write).notify(summary);
    expect(write).toHaveBeenCalledWith(expect.stringContaining('REQ-2'));
  });
});

describe('TelegramNotifier', () => {
  it('sends plain text to the configured chat', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    await new TelegramNotifier('TOKEN', '42', fetchImpl as unknown as typeof fetch).notify(summary);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.telegram.org/botTOKEN/sendMessage');
    expect(JSON.parse(init.body as string)).toMatchObject({ chat_id: '42', disable_web_page_preview: true });
  });

  it('fails without leaking the token', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 401 }));
    const notifier = new TelegramNotifier('SECRET-TOKEN', '42', fetchImpl as unknown as typeof fetch);
    const error = await notifier.notify(summary).catch((e: Error) => e);
    expect(String(error)).toContain('401');
    expect(String(error)).not.toContain('SECRET-TOKEN');
  });

  const failing = (status: number, body: unknown) =>
    new TelegramNotifier('T', '42', (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch)
      .message('oi')
      .catch((e: NotifyError) => e);

  it('treats only a 400 about the text itself as final', async () => {
    expect(await failing(400, { description: 'Bad Request: message is too long' })).toMatchObject({ permanent: true });
    expect(await failing(400, { description: 'Bad Request: chat not found' })).toMatchObject({ permanent: false, doubtful: false });
    expect(await failing(400, { description: 'Bad Request: something new' })).toMatchObject({ permanent: false, doubtful: true });
    for (const status of [401, 403, 500, 502]) expect(await failing(status, {})).toMatchObject({ permanent: false });
  });

  it('carries the wait a rate limit asked for', async () => {
    expect(await failing(429, { parameters: { retry_after: 7 } })).toMatchObject({ permanent: false, retryAfterMs: 7000 });
  });
});
