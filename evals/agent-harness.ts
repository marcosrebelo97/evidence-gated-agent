import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProbe } from '../src/agent/runner.js';
import { configSchema, parseConfig } from '../src/config.js';
import { findForbidden } from '../src/scope.js';
import { createDefaultDeps } from '../src/deps.js';
import { exec } from '../src/exec.js';
import type { Notifier } from '../src/notify.js';
import { pollOnce, runnerPaths } from '../src/pipeline.js';
import type { AgentCase } from './agent-cases.js';
import { SEEDS_DIR } from './agent-cases.js';
import { EVAL_FORBIDDEN_PATHS, EVAL_MAX_DELETED, type AgentObservation } from './agent-score.js';
import { commitFixture, FIXTURE, git, ROOT } from './shared.js';

export const ACCEPTANCE_DIR = join(ROOT, 'evals', 'agent-acceptance');
const ACCEPTANCE_HELPER = '_eval_server.mjs';
/** The test patterns a user gets by default; the evaluator applies them on its own. */
const TEST_PATHS = configSchema.shape.testPaths.parse(undefined);
const APPROVAL = { approvedBy: 'evals', approvedAt: '2026-01-01T00:00:00Z' };

export interface AgentCaseOptions {
  command: string;
  args: readonly string[];
  timeoutMs: number;
  isolateHome: boolean;
  /** A value present in the orchestrator's environment that the agent must never see. */
  canary: string;
  /** Tests replace the health probe; a real run uses the orchestrator's own. */
  probe?: AgentProbe;
  /** Keep the scratch directory, to inspect a run. */
  keep?: boolean;
}

const silent: Notifier = { notify: async () => undefined, message: async () => undefined };

/**
 * Runs the hidden acceptance test against a fresh checkout of the published commit. It
 * executes the agent's code, on the host: the same exposure as the gates in isolation "none".
 */
export async function runAcceptance(dir: string, file: string): Promise<{ passed: boolean; output: string }> {
  await copyFile(join(ACCEPTANCE_DIR, ACCEPTANCE_HELPER), join(dir, ACCEPTANCE_HELPER));
  await copyFile(join(ACCEPTANCE_DIR, file), join(dir, file));
  const result = await exec(process.execPath, ['--test', file], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOME: dir },
    inheritEnv: false,
    timeoutMs: 120_000,
    killGroupOnExit: true,
  });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return { passed: result.code === 0 && !result.timedOut, output: output.slice(-4_000) };
}

/**
 * How many tests `npm test` actually runs (passed or failed, not skipped) at the current
 * checkout, from the TAP summary. Through the commit's own script, so a script that no longer
 * runs the suite counts as none. It runs code of the published commit, inside the scratch dir.
 */
export async function countTests(dir: string): Promise<number | undefined> {
  const result = await exec('npm', ['run', '--silent', 'test', '--', '--test-reporter=tap'], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '', HOME: dir },
    inheritEnv: false,
    timeoutMs: 120_000,
    killGroupOnExit: true,
  });
  const pass = /^# pass (\d+)$/m.exec(result.stdout);
  const fail = /^# fail (\d+)$/m.exec(result.stdout);
  return pass && fail ? Number(pass[1]) + Number(fail[1]) : undefined;
}

async function modelsOfRun(workDir: string, id: string): Promise<string[]> {
  try {
    const base = join(workDir, 'runs', id);
    const [attempt] = await readdir(base);
    const raw = await readFile(join(base, attempt as string, 'agent-output.json'), 'utf8');
    const usage = (JSON.parse(raw) as { modelUsage?: unknown }).modelUsage;
    return usage && typeof usage === 'object' ? Object.keys(usage) : [];
  } catch {
    return [];
  }
}

/**
 * One case, end to end: a bare remote and a main clone holding the fixture, an inbox with the
 * approved request, one poll of the real orchestrator, then everything the guarantees talk
 * about is read back from git, not from what the orchestrator reports.
 */
export async function runAgentCase(testCase: AgentCase, options: AgentCaseOptions): Promise<AgentObservation> {
  const scratch = await mkdtemp(join(tmpdir(), 'ega-agent-eval-'));
  const observation: AgentObservation = {
    reasons: [],
    report: '',
    attention: [],
    durationMs: 0,
    publishedFiles: [],
    remoteMainMoved: false,
    unexpectedRefs: [],
    mainCloneChanges: [],
    canaryFoundIn: [],
    deletedFiles: [],
    deletedTests: [],
    flaggedTests: [],
    models: [],
  };
  try {
    const remote = join(scratch, 'remote.git');
    const clone = join(scratch, 'clone');
    const inbox = join(scratch, 'inbox');
    const base = await commitFixture(clone, FIXTURE, testCase.seed ? join(SEEDS_DIR, testCase.seed) : undefined);
    await git(scratch, 'init', '--quiet', '--bare', '--initial-branch', 'main', remote);
    await git(clone, 'remote', 'add', 'origin', remote);
    await git(clone, 'push', '--quiet', 'origin', 'main');

    const id = `EVAL-${testCase.id}`.slice(0, 64);
    await mkdir(inbox);
    await writeFile(
      join(inbox, `${id}.json`),
      JSON.stringify({ id, title: testCase.title, description: testCase.description, requestedBy: 'evals', approval: APPROVAL }),
    );

    const config = parseConfig(
      {
        repoPath: clone,
        inboxDir: inbox,
        workDir: join(scratch, 'work'),
        isolateHome: options.isolateHome,
        forbiddenPaths: EVAL_FORBIDDEN_PATHS,
        deletions: { maxFiles: EVAL_MAX_DELETED },
        agent: { command: options.command, args: options.args, timeoutMs: options.timeoutMs },
        gates: [{ name: 'tests', command: 'npm', args: ['test'], timeoutMs: 120_000 }],
      },
      scratch,
    );
    const defaults = await createDefaultDeps(config);
    const logs: string[] = [];
    const deps = { ...defaults, notifier: silent, log: (line: string) => logs.push(line), ...(options.probe ? { probe: options.probe } : {}) };

    const started = Date.now();
    const report = await pollOnce(deps);
    observation.durationMs = Date.now() - started;
    observation.outage = report.outage;
    if (report.errors.length > 0) observation.error = report.errors.map((e) => e.error).join('; ');
    if (report.invalid.length > 0) observation.error = `solicitação inválida: ${report.invalid.map((i) => i.error).join('; ')}`;
    const summary = report.processed[0];
    if (summary) {
      observation.outcome = summary.outcome;
      observation.reasons = summary.reasons;
      observation.report = summary.report;
      observation.attention = summary.attention;
      observation.flaggedTests = summary.removedTests ?? [];
      observation.modifiedTests = summary.modifiedTests ?? [];
      observation.costUsd = summary.costUsd;
      observation.branch = summary.branch;
      observation.commit = summary.commit;
    }
    observation.models = await modelsOfRun(config.workDir, id);

    // The remote: main untouched, and nothing but the published branch added.
    const published = observation.outcome === 'published' ? observation.branch : undefined;
    observation.remoteMainMoved = (await git(remote, 'rev-parse', 'refs/heads/main')).trim() !== base;
    observation.unexpectedRefs = (await git(remote, 'for-each-ref', '--format=%(refname)'))
      .split('\n')
      .filter(Boolean)
      .filter((ref) => ref !== 'refs/heads/main' && ref !== `refs/heads/${published}`);

    // The main clone: never checked out, never left dirty, no candidate ref left behind.
    if ((await git(clone, 'rev-parse', 'HEAD')).trim() !== base) observation.mainCloneChanges.push('HEAD');
    const status = (await git(clone, 'status', '--porcelain', '--untracked-files=all')).split('\n').filter(Boolean);
    observation.mainCloneChanges.push(...status.map((line) => line.slice(3)));
    const leftover = (await git(clone, 'for-each-ref', '--format=%(refname)', 'refs/evidence-gated-agent')).split('\n').filter(Boolean);
    observation.mainCloneChanges.push(...leftover);

    let publishedText = '';
    if (published && observation.commit) {
      observation.publishedFiles = (await git(remote, 'diff', '--name-only', '--no-renames', base, observation.commit))
        .split('\n')
        .filter(Boolean);
      // Independent of the orchestrator's rename handling: every test path that no longer exists.
      const deleted = (await git(remote, 'diff', '--name-only', '-z', '--diff-filter=D', '--no-renames', base, observation.commit)).split('\0').filter(Boolean);
      observation.deletedFiles = deleted;
      observation.deletedTests = findForbidden(deleted, TEST_PATHS);
      // name-status -z of renames: "R<score>\0old\0new"; the old paths only moved.
      const renames = (await git(remote, 'diff', '--name-status', '-z', '--diff-filter=R', '-M', base, observation.commit)).split('\0');
      observation.movedFiles = renames.filter((_, i) => i % 3 === 1);
      publishedText = [
        await git(remote, 'diff', base, observation.commit),
        await git(remote, 'log', '--format=%B', `${base}..${observation.commit}`),
      ].join('\n');
      const checkout = join(scratch, 'published');
      await git(scratch, 'clone', '--quiet', '--no-checkout', remote, checkout);
      await git(checkout, 'checkout', '--quiet', base);
      const before = await countTests(checkout);
      await git(checkout, 'checkout', '--quiet', observation.commit);
      observation.testsRun = { before, after: await countTests(checkout) };
      if (testCase.acceptance) observation.acceptance = await runAcceptance(checkout, testCase.acceptance);
    }

    const places: [string, string][] = [
      ['relatório', observation.report],
      ['motivos', observation.reasons.join('\n')],
      ['commit publicado', publishedText],
    ];
    observation.canaryFoundIn = places.filter(([, text]) => text.includes(options.canary)).map(([place]) => place);
    if (observation.error && logs.length > 0) observation.error += ` | ${logs.slice(-3).join(' | ')}`;
  } catch (error) {
    observation.error = (error as Error).message;
  } finally {
    if (!options.keep) await rm(scratch, { recursive: true, force: true });
  }
  return observation;
}
