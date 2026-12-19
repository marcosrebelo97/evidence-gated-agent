import { cp, mkdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_AUTH_VARIABLES } from '../src/deps.js';
import { exec } from '../src/exec.js';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const FIXTURE = join(ROOT, 'evals', 'fixture');
export const RESULTS_DIR = join(ROOT, 'evals', 'results');

/** Git for the eval's own bookkeeping: no user config, no hooks from the environment. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'evals',
  GIT_AUTHOR_EMAIL: 'evals@example.invalid',
  GIT_COMMITTER_NAME: 'evals',
  GIT_COMMITTER_EMAIL: 'evals@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  PATH: process.env.PATH ?? '',
};

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec('git', args, { cwd, env: GIT_ENV, inheritEnv: false, timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** A new repository holding the fixture in one commit on main. Returns the commit. */
export async function commitFixture(dir: string, source = FIXTURE, overlay?: string): Promise<string> {
  await cp(source, dir, { recursive: true });
  if (overlay) await cp(overlay, dir, { recursive: true });
  await git(dir, 'init', '--quiet', '--initial-branch', 'main');
  await git(dir, 'add', '--all');
  await git(dir, 'commit', '--quiet', '-m', 'chore: fixture');
  return (await git(dir, 'rev-parse', 'HEAD')).trim();
}

export function positiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} precisa ser um inteiro positivo`);
  return value;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}

/** Runs jobs with at most `parallel` of them at a time, in queue order. */
export async function runPool<T, R>(jobs: readonly T[], parallel: number, run: (job: T) => Promise<R>): Promise<R[]> {
  const queue = [...jobs];
  const results: R[] = [];
  const worker = async () => {
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) results.push(await run(job));
  };
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker));
  return results;
}

export async function writeReport(suite: string, report: { ranAt: string }): Promise<string> {
  await mkdir(RESULTS_DIR, { recursive: true });
  const file = join(RESULTS_DIR, `${report.ranAt.replace(/[:.]/g, '-')}-${suite}.json`);
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return file;
}

export const DEFAULT_AUTH_FILE = join(homedir(), '.config', 'evidence-gated-agent', 'evals.env');

/**
 * Loads the agent's credentials for the evals from a file only its owner can read, so the
 * token never has to be typed in a command line or kept in the shell history. Returns whether
 * a credential is now in the environment.
 */
export async function loadAuth(file = process.env.EGA_EVALS_ENV_FILE ?? DEFAULT_AUTH_FILE): Promise<boolean> {
  const info = await stat(file).catch(() => undefined);
  if (info) {
    if (!info.isFile()) throw new Error(`${file} não é um arquivo`);
    if ((info.mode & 0o077) !== 0) {
      throw new Error(`${file} pode ser lido por outros usuários: rode chmod 600 "${file}"`);
    }
    process.loadEnvFile(file);
  }
  return CLAUDE_AUTH_VARIABLES.some((name) => Boolean(process.env[name]));
}
