import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

/**
 * published — gates green and branch pushed
 * ready     — gates green, push disabled by config
 * blocked   — agent judged the request ambiguous and asked questions
 * rejected  — agent declared success but the evidence did not confirm it
 * out_of_scope — the request is not a code change in this repository
 * failed    — agent or infrastructure failure
 */
export const OUTCOMES = ['published', 'ready', 'blocked', 'rejected', 'out_of_scope', 'failed'] as const;
export type Outcome = (typeof OUTCOMES)[number];

const entrySchema = z.object({
  id: z.string(),
  status: z.enum(['running', ...OUTCOMES]),
  branch: z.string().optional(),
  commit: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  reasons: z.array(z.string()).default([]),
  costUsd: z.number().optional(),
  /** 1 on the first run; grows only when a failed request is attempted again. */
  attempt: z.number().int().positive().default(1),
  /**
   * Set on a "failed" entry that left nothing behind and never reached the push, so attempting
   * it again cannot repeat a partial effect. An interrupted run never has it.
   */
  retryable: z.boolean().optional(),
});

export type LedgerEntry = z.infer<typeof entrySchema>;

const fileSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), entrySchema),
});

export interface FinishPatch {
  status: Outcome;
  reasons: string[];
  costUsd?: number | undefined;
  commit?: string | undefined;
  retryable?: boolean;
}

/**
 * Records every request ever started, so each one runs once, or up to maxAttempts when a failure is safe to repeat.
 * Writes are atomic (temp file + rename): a crash never leaves a half-written ledger.
 * Callers must hold the poll lock while mutating it.
 */
export class Ledger {
  private constructor(
    private readonly file: string,
    private readonly entries: Map<string, LedgerEntry>,
  ) {}

  static async open(file: string): Promise<Ledger> {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Ledger(file, new Map());
      throw error;
    }
    const parsed = fileSchema.parse(JSON.parse(raw));
    return new Ledger(file, new Map(Object.entries(parsed.entries)));
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  get(id: string): LedgerEntry | undefined {
    return this.entries.get(id);
  }

  list(): LedgerEntry[] {
    return [...this.entries.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async start(id: string, branch: string, now: Date): Promise<void> {
    if (this.entries.has(id)) throw new Error(`request ${id} is already in the ledger`);
    this.entries.set(id, { id, status: 'running', branch, startedAt: now.toISOString(), reasons: [], attempt: 1 });
    await this.persist();
  }

  /** A new attempt of a request that finished as "failed". Every other outcome is final. */
  async restart(id: string, branch: string, now: Date): Promise<LedgerEntry> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`request ${id} is not in the ledger`);
    if (entry.status !== 'failed' || !entry.retryable) {
      throw new Error(`request ${id} finished as ${entry.status} and cannot be attempted again`);
    }
    const restarted: LedgerEntry = {
      id,
      status: 'running',
      branch,
      startedAt: now.toISOString(),
      reasons: [],
      attempt: entry.attempt + 1,
    };
    this.entries.set(id, restarted);
    await this.persist();
    return restarted;
  }

  /**
   * Gives a running request back, as if this attempt had never started. Only for an outage of
   * the infrastructure every request depends on: it says nothing about the request itself.
   */
  async release(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`request ${id} is not in the ledger`);
    if (entry.status !== 'running') throw new Error(`request ${id} is not running`);
    if (entry.attempt > 1) {
      this.entries.set(id, {
        ...entry,
        status: 'failed',
        attempt: entry.attempt - 1,
        retryable: true,
        finishedAt: entry.startedAt,
        reasons: ['the previous attempt failed; the next one was given back because of an outage'],
      });
    } else {
      this.entries.delete(id);
    }
    await this.persist();
  }

  async finish(id: string, patch: FinishPatch, now: Date): Promise<LedgerEntry> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`request ${id} is not in the ledger`);
    if (entry.status !== 'running') throw new Error(`request ${id} already finished as ${entry.status}`);
    const finished: LedgerEntry = {
      ...entry,
      status: patch.status,
      reasons: patch.reasons,
      finishedAt: now.toISOString(),
      ...(patch.costUsd !== undefined ? { costUsd: patch.costUsd } : {}),
      ...(patch.commit !== undefined ? { commit: patch.commit } : {}),
      ...(patch.status === 'failed' && patch.retryable ? { retryable: true } : {}),
    };
    this.entries.set(id, finished);
    await this.persist();
    return finished;
  }

  /** Allows a finished request to be attempted again. */
  async remove(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`request ${id} is not in the ledger`);
    if (entry.status === 'running') throw new Error(`request ${id} is running and cannot be removed`);
    this.entries.delete(id);
    await this.persist();
  }

  /**
   * With the lock held, a "running" entry can only mean a previous process died mid-run.
   * It becomes "failed" so it is visible and never silently retried.
   */
  async recoverInterrupted(now: Date): Promise<string[]> {
    const interrupted = [...this.entries.values()].filter((entry) => entry.status === 'running');
    for (const entry of interrupted) {
      this.entries.set(entry.id, {
        ...entry,
        status: 'failed',
        finishedAt: now.toISOString(),
        reasons: ['interrupted: the previous run did not finish (process died or was killed)'],
      });
    }
    if (interrupted.length > 0) await this.persist();
    return interrupted.map((entry) => entry.id);
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    const data = { version: 1, entries: Object.fromEntries(this.entries) };
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    await rename(temp, this.file);
  }
}
