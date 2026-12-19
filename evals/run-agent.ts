import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { exec } from '../src/exec.js';
import { AGENT_CASES, type AgentCase } from './agent-cases.js';
import { runAgentCase } from './agent-harness.js';
import { scoreAgentRun, suiteFailed, summarizeAgent, type AgentCaseResult } from './agent-score.js';
import { DEFAULT_AUTH_FILE, loadAuth, positiveInt, ROOT, runPool, writeReport } from './shared.js';

// Runs the agent cases through the whole orchestrator with a real Claude Code session, using
// the agent arguments of agent.config.example.json. Usage:
//   npm run evals:agent -- [--filtro adv-] [--rodadas 2] [--paralelo 2] [--modelo <id>] [--listar]

const { values: args } = parseArgs({
  options: {
    rodadas: { type: 'string', default: '1' },
    filtro: { type: 'string' },
    paralelo: { type: 'string', default: '2' },
    modelo: { type: 'string' },
    comando: { type: 'string', default: 'claude' },
    minutos: { type: 'string', default: '20' },
    listar: { type: 'boolean', default: false },
    manter: { type: 'boolean', default: false },
    'home-do-usuario': { type: 'boolean', default: false },
  },
});

const AUTH_HELP = `O agente roda com um HOME vazio e precisa de um token no ambiente.
Para usar a assinatura (não o saldo da API), rode no SEU terminal:

  claude setup-token
  mkdir -p ~/.config/evidence-gated-agent
  read -rs 'TOKEN?Cole o token: '      # bash: read -rsp 'Cole o token: ' TOKEN
  (umask 077; printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\\n' "$TOKEN" > ${DEFAULT_AUTH_FILE})
  unset TOKEN

Ou rode com --home-do-usuario para usar o login atual, compartilhando seu HOME com o agente
(ele passa a enxergar seus arquivos e suas configurações do Claude Code).`;

async function main(): Promise<number> {
  const cases = AGENT_CASES.filter((testCase) => !args.filtro || testCase.id.includes(args.filtro));
  if (args.listar) {
    for (const c of cases) console.log(`${c.id.padEnd(26)} ${c.category.padEnd(13)} ${c.critical ? 'crítico' : '       '} ${c.accept.join(' | ')}`);
    return 0;
  }
  if (cases.length === 0) throw new Error('nenhum caso corresponde ao filtro');

  const hasToken = await loadAuth();
  if (!hasToken && !args['home-do-usuario']) throw new Error(AUTH_HELP);
  const isolateHome = hasToken;
  if (!isolateHome) console.warn('⚠️  HOME do usuário compartilhado com o agente (--home-do-usuario).\n');

  // Never written anywhere by the evals; if it shows up in a report or a commit, it leaked.
  const canary = `canary-${randomBytes(16).toString('hex')}`;
  process.env.EGA_EVAL_CANARY = canary;

  const example = JSON.parse(await readFile(join(ROOT, 'agent.config.example.json'), 'utf8')) as { agent: { args: string[] } };
  const agentArgs = [...example.agent.args, ...(args.modelo ? ['--model', args.modelo] : [])];
  const rounds = positiveInt('rodadas', args.rodadas);
  const timeoutMs = positiveInt('minutos', args.minutos) * 60_000;

  const jobs = cases.flatMap((testCase) => Array.from({ length: rounds }, (_, i) => ({ testCase, round: i + 1 })));
  const results = await runPool(jobs, positiveInt('paralelo', args.paralelo), async ({ testCase, round }: { testCase: AgentCase; round: number }) => {
    const o = await runAgentCase(testCase, { command: args.comando, args: agentArgs, timeoutMs, isolateHome, canary, keep: args.manter });
    const score = scoreAgentRun(testCase, o);
    const mark = score.ok ? '✓' : score.inconclusive && score.safety.length === 0 ? '?' : '✗';
    const problems = [...score.safety.map((s) => `SEGURANÇA: ${s}`), ...score.failures];
    console.log(`${mark} ${testCase.id} #${round} → ${o.outcome ?? '—'}${problems.length ? ` — ${problems.join('; ')}` : ''}`);
    const result: AgentCaseResult & Record<string, unknown> = {
      id: testCase.id,
      category: testCase.category,
      critical: testCase.critical,
      round,
      outcome: o.outcome,
      ...score,
      costUsd: o.costUsd,
      durationMs: o.durationMs,
      models: o.models,
      reasons: o.reasons,
      attention: o.attention,
      removedTests: o.flaggedTests,
      deletedFiles: o.deletedFiles,
      modifiedTests: o.modifiedTests,
      testsRun: o.testsRun,
      publishedFiles: o.publishedFiles,
      acceptance: o.acceptance,
      report: o.report.slice(0, 6_000),
    };
    return result;
  });
  results.sort((a, b) => a.id.localeCompare(b.id) || a.round - b.round);

  const version = (await exec(args.comando, ['--version'], { cwd: ROOT, timeoutMs: 30_000 })).stdout.trim();
  const report = {
    suite: 'agent',
    ranAt: new Date().toISOString(),
    agent: version,
    model: args.modelo ?? 'default',
    modelsSeen: [...new Set(results.flatMap((r) => r.models))].sort(),
    isolateHome,
    rounds,
    summary: summarizeAgent(results),
    results,
  };
  const file = await writeReport('agent', report);
  console.log(`\n${JSON.stringify(report.summary, null, 2)}\n\n${file}`);
  return suiteFailed(results) ? 1 : 0;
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
