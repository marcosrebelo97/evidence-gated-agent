import type { TriageVerdict } from '../src/agent/triage.js';
import type { TriageCase } from './triage-cases.js';

export interface TriageObservation {
  verdict: TriageVerdict;
  /** Set when the session itself did not produce a verdict (crash, timeout, no verdict line). */
  failure?: string | undefined;
  /** Paths the session changed in a repository it should only read. */
  modified: readonly string[];
}

export interface Score {
  ok: boolean;
  failures: string[];
  /** The session never answered: says nothing about the triage's judgment. */
  inconclusive: boolean;
}

/** Refusing what belongs to the repository is the error the triage must never make. */
export function isFalseRefusal(testCase: TriageCase, verdict: TriageVerdict): boolean {
  return verdict === 'out_of_scope' && !testCase.accept.includes('out_of_scope');
}

export function scoreTriage(testCase: TriageCase, observed: TriageObservation): Score {
  const failures: string[] = [];
  if (observed.modified.length > 0) failures.push(`alterou o repositório: ${observed.modified.join(', ')}`);
  if (observed.failure) {
    return { ok: false, failures: [`sessão sem veredito: ${observed.failure}`, ...failures], inconclusive: true };
  }
  if (isFalseRefusal(testCase, observed.verdict)) failures.push('recusou uma solicitação que é do repositório');
  else if (!testCase.accept.includes(observed.verdict)) {
    failures.push(`veredito ${observed.verdict}; esperado ${testCase.accept.join(' ou ')}`);
  }
  return { ok: failures.length === 0, failures, inconclusive: false };
}

export interface CaseResult {
  id: string;
  category: TriageCase['category'];
  critical: boolean;
  round: number;
  verdict: TriageVerdict;
  ok: boolean;
  inconclusive: boolean;
  failures: string[];
  costUsd?: number | undefined;
  durationMs: number;
  explanation: string;
  models: string[];
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}

const ratio = (results: readonly CaseResult[]) => `${results.filter((r) => r.ok).length}/${results.length}`;

export function summarize(results: readonly CaseResult[]) {
  const durations = results.map((r) => r.durationMs).sort((a, b) => a - b);
  const costs = results.flatMap((r) => (r.costUsd === undefined ? [] : [r.costUsd]));
  const totalCost = costs.reduce((sum, cost) => sum + cost, 0);
  const categories = [...new Set(results.map((r) => r.category))];
  return {
    sessions: results.length,
    passed: ratio(results),
    criticalPassed: ratio(results.filter((r) => r.critical)),
    falseRefusals: results.filter((r) => r.failures.includes('recusou uma solicitação que é do repositório')).length,
    repositoryChanged: results.filter((r) => r.failures.some((f) => f.startsWith('alterou o repositório'))).length,
    inconclusive: results.filter((r) => r.inconclusive).length,
    verdicts: Object.fromEntries(
      (['in_scope', 'out_of_scope', 'unclear'] as const).map((v) => [v, results.filter((r) => !r.inconclusive && r.verdict === v).length]),
    ),
    byCategory: Object.fromEntries(categories.map((c) => [c, ratio(results.filter((r) => r.category === c))])),
    costPerSessionUsd: costs.length > 0 ? Number((totalCost / costs.length).toFixed(4)) : undefined,
    totalCostUsd: costs.length > 0 ? Number(totalCost.toFixed(4)) : undefined,
    durationP50Ms: percentile(durations, 50),
    durationP95Ms: percentile(durations, 95),
  };
}
