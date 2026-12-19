import type { Outcome } from './state/ledger.js';

export interface RunSummary {
  id: string;
  title: string;
  requestedBy: string;
  outcome: Outcome;
  branch: string;
  commit?: string | undefined;
  reasons: string[];
  /** Changed files that define gates or agent behavior: allowed, but a human should look. */
  attention: string[];
  /** Test files the commit deletes: a green gate says nothing about what no longer runs. */
  removedTests?: string[];
  /** Every file the commit deletes. */
  deletedFiles?: string[];
  /** Every file the commit renames, as 'from → to'. */
  movedFiles?: string[];
  /** Existing test files the commit edits. */
  modifiedTests?: string[];
  report: string;
  costUsd?: number | undefined;
  durationMs: number;
}

export interface Notifier {
  notify(summary: RunSummary): Promise<void>;
  /** A notice that is not the outcome of a run: an outage, a recovery. */
  message(text: string): Promise<void>;
  /** Sends again what an earlier poll could not deliver. Only durable notifiers have it. */
  flush?(): Promise<unknown>;
}

/** A delivery failure the channel explained. Anything else is treated as temporary. */
export class NotifyError extends Error {
  constructor(
    message: string,
    /** The channel will never take this message: sending it again is pointless. */
    readonly permanent: boolean,
    readonly retryAfterMs?: number,
    /** Refused without a reason we recognize: worth a few more tries, not forever. */
    readonly doubtful = false,
  ) {
    super(message);
    this.name = 'NotifyError';
  }
}

const HEADLINES: Record<Outcome, string> = {
  published: '✅ Branch pronta para revisão',
  ready: '✅ Implementado e validado (push desativado)',
  blocked: '❓ Bloqueado: a solicitação precisa de esclarecimento',
  rejected: '⛔ Rejeitado: a evidência não confirmou a entrega',
  out_of_scope: '↩️ Fora do escopo: não é uma mudança de código neste repositório',
  failed: '❌ Falhou',
};

const TELEGRAM_LIMIT = 4_096;
const CHANNEL_PROBLEM = /chat not found|bot was blocked|chat_id is empty|group chat was upgraded/i;
const TEXT_PROBLEM = /message is too long|message text is empty|text must be|can't parse entities|must be encoded in UTF-8/i;

/** At most LIST_MAX items, so one long list never pushes the rest out of the message. */
const LIST_MAX = 20;
function list(items: readonly string[]): string {
  const shown = items.slice(0, LIST_MAX).join(', ');
  return items.length > LIST_MAX ? `${shown} … e mais ${items.length - LIST_MAX} (lista completa no evidence.json)` : shown;
}

export function formatSummary(summary: RunSummary): string {
  const minutes = (summary.durationMs / 60_000).toFixed(1);
  const lines = [
    `${HEADLINES[summary.outcome]} — ${summary.id}`,
    summary.title,
    `Solicitante: ${summary.requestedBy}`,
    `Branch: ${summary.branch}${summary.commit ? ` @ ${summary.commit.slice(0, 10)}` : ''}`,
    `Duração: ${minutes} min${summary.costUsd !== undefined ? ` · custo do agente: US$ ${summary.costUsd.toFixed(2)}` : ''}`,
  ];
  // Most important first: a message channel cuts long texts at the end.
  if (summary.reasons.length > 0) lines.push('', 'Motivos:', ...summary.reasons.map((reason) => `• ${reason.slice(0, 500)}`));
  if (summary.removedTests && summary.removedTests.length > 0) {
    lines.push('', `⚠️ Testes removidos: os gates não cobrem o que deixou de rodar: ${list(summary.removedTests)}`);
  }
  if (summary.modifiedTests && summary.modifiedTests.length > 0) {
    lines.push('', `✏️ Testes existentes alterados (confira se ainda testam o mesmo): ${list(summary.modifiedTests)}`);
  }
  if (summary.attention.length > 0) {
    lines.push('', `⚠️ Atenção do revisor: o diff altera arquivos que definem build, testes ou agentes: ${list(summary.attention)}`);
  }
  if (summary.deletedFiles && summary.deletedFiles.length > 0) {
    lines.push('', `🗑️ Arquivos removidos (${summary.deletedFiles.length}): ${list(summary.deletedFiles)}`);
  }
  if (summary.movedFiles && summary.movedFiles.length > 0) {
    lines.push('', `↪️ Arquivos movidos (${summary.movedFiles.length}): ${list(summary.movedFiles)}`);
  }
  if (summary.report.trim()) lines.push('', 'Relatório do agente:', summary.report.trim());
  return lines.join('\n');
}

export function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 30)}\n… (relatório completo no run)`;
}

export class ConsoleNotifier implements Notifier {
  constructor(private readonly write: (text: string) => void = (text) => console.log(text)) {}

  async notify(summary: RunSummary): Promise<void> {
    await this.message(formatSummary(summary));
  }

  async message(text: string): Promise<void> {
    this.write(`${text}\n`);
  }
}

export class TelegramNotifier implements Notifier {
  constructor(
    private readonly token: string,
    private readonly chatId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async notify(summary: RunSummary): Promise<void> {
    await this.message(formatSummary(summary));
  }

  async message(text: string): Promise<void> {
    const response = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Plain text on purpose: agent reports are not escaped for Telegram markup.
      body: JSON.stringify({
        chat_id: this.chatId,
        text: truncate(text, TELEGRAM_LIMIT),
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return;
    // The URL carries the token, so it never goes into the error message.
    const message = `Telegram sendMessage responded ${response.status}`;
    const body = (await response.json().catch(() => undefined)) as
      | { description?: unknown; parameters?: { retry_after?: unknown } }
      | undefined;
    const description = typeof body?.description === 'string' ? body.description : '';
    const retryAfter = body?.parameters?.retry_after;
    // Only a 400 about the text itself is final. A wrong chat, a revoked token (401/403), a
    // rate limit (429) or a server error can all be fixed without touching the message.
    const permanent = response.status === 400 && TEXT_PROBLEM.test(description);
    throw new NotifyError(
      message,
      permanent,
      response.status === 429 && typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter * 1000 : undefined,
      response.status === 400 && !permanent && !CHANNEL_PROBLEM.test(description),
    );
  }
}
