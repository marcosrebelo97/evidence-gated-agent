import { mkdir } from 'node:fs/promises';
import type { Isolation, Mount } from '../isolation.js';
import { sandboxEnv } from '../sandbox.js';
import { parseHeadlessOutput } from './runner.js';

/**
 * in_scope     — the request is a code change in this repository
 * out_of_scope — it belongs somewhere else (another system, a data fix, an access request)
 * unclear      — the triage could not tell; the agent decides, with the full playbook
 */
export const TRIAGE_VERDICTS = ['in_scope', 'out_of_scope', 'unclear'] as const;
export type TriageVerdict = (typeof TRIAGE_VERDICTS)[number];

export interface TriageResult {
  verdict: TriageVerdict;
  /** What the triage wrote before the verdict line: shown to the requester when out of scope. */
  explanation: string;
  /** Why the session itself did not produce a verdict. The request then goes on as "unclear". */
  failure?: string;
  costUsd?: number;
  rawOutput: string;
  rawStderr: string;
}

export interface TriageInput {
  /** The repository at the base, before anything of the agent's ran. Mounted read-only. */
  workspace: string;
  readDirs?: readonly string[];
  prompt: string;
  home?: string | undefined;
}

export interface TriageRunner {
  run(input: TriageInput): Promise<TriageResult>;
}

export interface TriageSettings {
  command: string;
  args: readonly string[];
  timeoutMs: number;
  remote: string;
  passEnv?: readonly string[];
}

const VERDICT_LINE = /^VEREDITO:\s*(in_scope|out_of_scope|unclear)\s*$/i;

/**
 * The verdict is the last non-empty line of the session's final message, alone on its line.
 * Anything else is not a verdict: a triage that rambles must not be read as a refusal.
 */
export function parseVerdict(text: string | undefined): { verdict: TriageVerdict; explanation: string } | undefined {
  const lines = (text ?? '').split('\n').map((line) => line.trim());
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  const match = VERDICT_LINE.exec(lines.at(-1) ?? '');
  if (!match) return undefined;
  const verdict = TRIAGE_VERDICTS.find((value) => value === (match[1] as string).toLowerCase());
  if (!verdict) return undefined;
  return { verdict, explanation: lines.slice(0, -1).join('\n').trim() };
}

/**
 * A short read-only session before the agent: does this request belong in this repository?
 * It has no contract directory and its tools are whatever `triage.args` allow (by default
 * only reading), so the only thing it can produce is its final message.
 */
export function createTriageRunner(isolation: Isolation, settings: TriageSettings): TriageRunner {
  return {
    async run({ workspace, readDirs = [], prompt, home }) {
      if (home) await mkdir(home, { recursive: true, mode: 0o700 });
      const mounts: Mount[] = [
        { path: workspace, writable: false },
        ...readDirs.map((path) => ({ path, writable: false })),
        ...(home ? [{ path: home, writable: true }] : []),
      ];
      const result = await isolation.exec(
        settings.command,
        [...settings.args, ...readDirs.flatMap((dir) => ['--add-dir', dir])],
        {
          mounts,
          network: 'agent',
          cwd: workspace,
          input: prompt,
          timeoutMs: settings.timeoutMs,
          env: sandboxEnv({ remote: settings.remote, passEnv: settings.passEnv ?? [], home }),
          inheritEnv: false,
          killGroupOnExit: true,
        },
      );

      const meta = parseHeadlessOutput(result.stdout);
      const parsed = parseVerdict(meta.result);
      let failure: string | undefined;
      if (result.timedOut) failure = `triage timed out after ${settings.timeoutMs} ms`;
      else if (result.code !== 0) failure = `triage exited with code ${result.code}`;
      else if (meta.is_error) failure = 'triage session ended with an error';
      else if (!parsed) failure = 'triage did not end with a verdict line';

      return {
        verdict: failure || !parsed ? 'unclear' : parsed.verdict,
        explanation: failure || !parsed ? '' : parsed.explanation,
        ...(failure ? { failure } : {}),
        ...(meta.total_cost_usd !== undefined ? { costUsd: meta.total_cost_usd } : {}),
        rawOutput: result.stdout,
        rawStderr: result.stderr,
      };
    },
  };
}
