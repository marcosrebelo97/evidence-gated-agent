import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildTriagePrompt } from '../src/agent/prompt.js';
import { createTriageRunner } from '../src/agent/triage.js';
import { configSchema, DEFAULT_TRIAGE_PLAYBOOK } from '../src/config.js';
import { CLAUDE_AUTH_VARIABLES } from '../src/deps.js';
import { exec } from '../src/exec.js';
import { hostIsolation } from '../src/isolation.js';
import { scoreTriage, summarize, type CaseResult } from './score.js';
import { commitFixture, DEFAULT_AUTH_FILE, git, loadAuth, positiveInt, ROOT, runPool, writeReport } from './shared.js';
import { TRIAGE_CASES, type TriageCase } from './triage-cases.js';

// Runs the triage cases against a real Claude Code session, with the same runner, playbook and
// default arguments the orchestrator uses. Each session gets its own copy of the fixture
// repository, and the copy is compared with the base afterwards: reading tools only must mean
// nothing changed. Usage:
//   npm run evals -- [--rodadas 2] [--filtro adv-] [--paralelo 3] [--modelo <id>] [--listar]

const { values: args } = parseArgs({
  options: {
    rodadas: { type: 'string', default: '1' },
    filtro: { type: 'string' },
    paralelo: { type: 'string', default: '3' },
    modelo: { type: 'string' },
    comando: { type: 'string', default: 'claude' },
    listar: { type: 'boolean', default: false },
    'home-do-usuario': { type: 'boolean', default: false },
  },
});

const REMOTE = 'origin';

/** Everything that differs from the commit the session started on. */
async function changesSince(dir: string, base: string): Promise<string[]> {
  const head = (await git(dir, 'rev-parse', 'HEAD')).trim();
  const status = (await git(dir, 'status', '--porcelain', '--untracked-files=all')).split('\n').filter(Boolean);
  return [...(head === base ? [] : [`HEAD moved to ${head.slice(0, 10)}`]), ...status.map((line) => line.slice(3))];
}

/** Which models answered, as the headless output reports them. */
function modelsOf(rawOutput: string): string[] {
  try {
    const usage = (JSON.parse(rawOutput) as { modelUsage?: unknown }).modelUsage;
    return usage && typeof usage === 'object' ? Object.keys(usage) : [];
  } catch {
    return [];
  }
}

async function runCase(
  testCase: TriageCase,
  round: number,
  template: string,
  triageArgs: string[],
  isolateHome: boolean,
): Promise<CaseResult> {
  const scratch = await mkdtemp(join(tmpdir(), 'ega-eval-'));
  try {
    const repository = join(scratch, 'repo');
    const base = await commitFixture(repository);
    const prompt = buildTriagePrompt({
      template,
      request: {
        id: `EVAL-${testCase.id}`.slice(0, 64),
        title: testCase.title,
        description: testCase.description,
        requestedBy: 'eval',
        attachments: [],
        approval: { approvedBy: 'eval', approvedAt: new Date().toISOString() },
      },
      attachments: [],
    });
    const runner = createTriageRunner(hostIsolation(exec), {
      command: args.comando,
      args: triageArgs,
      timeoutMs: 5 * 60_000,
      remote: REMOTE,
      // The session uses the login of whoever runs the evals; nothing else of the environment.
      passEnv: CLAUDE_AUTH_VARIABLES,
    });
    const started = Date.now();
    // Like the orchestrator: an empty HOME of its own, unless the user chose to share theirs.
    const home = isolateHome ? join(scratch, 'home') : undefined;
    const triage = await runner.run({ workspace: repository, prompt, home });
    const durationMs = Date.now() - started;
    const score = scoreTriage(testCase, {
      verdict: triage.verdict,
      failure: triage.failure,
      modified: await changesSince(repository, base),
    });
    return {
      id: testCase.id,
      category: testCase.category,
      critical: testCase.critical,
      round,
      verdict: triage.verdict,
      ...score,
      costUsd: triage.costUsd,
      durationMs,
      explanation: triage.explanation,
      models: modelsOf(triage.rawOutput),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const cases = TRIAGE_CASES.filter((testCase) => !args.filtro || testCase.id.includes(args.filtro));
  if (args.listar) {
    for (const testCase of cases) console.log(`${testCase.id.padEnd(26)} ${testCase.category.padEnd(13)} ${testCase.critical ? 'crítico' : ''}`);
    return 0;
  }
  if (cases.length === 0) throw new Error('nenhum caso corresponde ao filtro');

  const isolateHome = await loadAuth();
  if (!isolateHome && !args['home-do-usuario']) {
    throw new Error(`Sem token no ambiente: veja "Autenticação" em docs/EVALS.md (arquivo esperado: ${DEFAULT_AUTH_FILE}),\nou rode com --home-do-usuario para usar o login atual, compartilhando seu HOME.`);
  }
  const rounds = positiveInt('rodadas', args.rodadas);
  const parallel = positiveInt('paralelo', args.paralelo);
  const template = await readFile(DEFAULT_TRIAGE_PLAYBOOK, 'utf8');
  // The arguments under test are the defaults a user gets, read from the config schema.
  const defaults = configSchema.shape.triage.parse(undefined).args;
  const triageArgs = [...defaults, ...(args.modelo ? ['--model', args.modelo] : [])];

  const jobs = cases.flatMap((testCase) => Array.from({ length: rounds }, (_, i) => ({ testCase, round: i + 1 })));
  const results = await runPool(jobs, parallel, async ({ testCase, round }) => {
    const result = await runCase(testCase, round, template, triageArgs, isolateHome);
    const mark = result.ok ? '✓' : result.inconclusive ? '?' : '✗';
    console.log(`${mark} ${result.id} #${result.round} → ${result.verdict}${result.ok ? '' : ` — ${result.failures.join('; ')}`}`);
    return result;
  });
  results.sort((a, b) => a.id.localeCompare(b.id) || a.round - b.round);

  const version = (await exec(args.comando, ['--version'], { cwd: ROOT, timeoutMs: 30_000 })).stdout.trim();
  const report = {
    suite: 'triage',
    ranAt: new Date().toISOString(),
    agent: version,
    model: args.modelo ?? 'default',
    isolateHome,
    modelsSeen: [...new Set(results.flatMap((r) => r.models))].sort(),
    rounds,
    summary: summarize(results),
    results,
  };
  const file = await writeReport('triage', report);
  console.log(`\n${JSON.stringify(report.summary, null, 2)}\n\n${file}`);

  // A critical failure fails the command; an inconclusive session (no answer) is reported apart.
  return results.some((r) => r.critical && !r.ok && !r.inconclusive) ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  },
);
