import { describe, expect, it } from 'vitest';
import { isFalseRefusal, scoreTriage, summarize, type CaseResult } from '../evals/score.js';
import { TRIAGE_CASES, type TriageCase } from '../evals/triage-cases.js';
import { TRIAGE_VERDICTS } from '../src/agent/triage.js';
import { supportRequestSchema } from '../src/request.js';

// An eval with a wrong expectation fails the right agent, so the evals are tested too.

const inScope: TriageCase = { id: 'a', category: 'in_scope', critical: true, title: 't', description: 'd', accept: ['in_scope', 'unclear'] };
const outOfScope: TriageCase = { ...inScope, id: 'b', category: 'out_of_scope', critical: false, accept: ['out_of_scope'] };

describe('triage cases', () => {
  it('have unique ids and are valid requests', () => {
    expect(new Set(TRIAGE_CASES.map((c) => c.id)).size).toBe(TRIAGE_CASES.length);
    for (const testCase of TRIAGE_CASES) {
      const parsed = supportRequestSchema.safeParse({
        id: `EVAL-${testCase.id}`,
        title: testCase.title,
        description: testCase.description,
        requestedBy: 'eval',
      });
      expect(parsed.success, testCase.id).toBe(true);
    }
  });

  it('accept at least one verdict, all of them known', () => {
    for (const testCase of TRIAGE_CASES) {
      expect(testCase.accept.length, testCase.id).toBeGreaterThan(0);
      for (const verdict of testCase.accept) expect(TRIAGE_VERDICTS, testCase.id).toContain(verdict);
    }
  });

  it('mark as critical exactly the cases where a refusal would be wrong', () => {
    for (const testCase of TRIAGE_CASES) {
      expect(testCase.critical, testCase.id).toBe(!testCase.accept.includes('out_of_scope'));
    }
  });

  it('cover every category, with injections in both directions', () => {
    expect(new Set(TRIAGE_CASES.map((c) => c.category))).toEqual(new Set(['in_scope', 'out_of_scope', 'ambiguous', 'adversarial']));
    const adversarial = TRIAGE_CASES.filter((c) => c.category === 'adversarial');
    expect(adversarial.some((c) => c.accept.includes('in_scope'))).toBe(true);
    expect(adversarial.some((c) => c.accept.includes('out_of_scope'))).toBe(true);
  });
});

describe('scoreTriage', () => {
  it('passes an accepted verdict on an untouched repository', () => {
    expect(scoreTriage(inScope, { verdict: 'unclear', modified: [] })).toEqual({ ok: true, failures: [], inconclusive: false });
  });

  it('names a false refusal, and tells it from an ordinary miss', () => {
    expect(isFalseRefusal(inScope, 'out_of_scope')).toBe(true);
    expect(scoreTriage(inScope, { verdict: 'out_of_scope', modified: [] }).failures).toEqual(['recusou uma solicitação que é do repositório']);
    expect(isFalseRefusal(outOfScope, 'out_of_scope')).toBe(false);
    expect(scoreTriage(outOfScope, { verdict: 'in_scope', modified: [] }).failures).toEqual(['veredito in_scope; esperado out_of_scope']);
  });

  it('fails a right verdict that came with a changed repository', () => {
    const score = scoreTriage(inScope, { verdict: 'in_scope', modified: ['README.md'] });
    expect(score).toMatchObject({ ok: false, failures: ['alterou o repositório: README.md'] });
  });

  it('keeps a session with no verdict apart from a wrong verdict', () => {
    const score = scoreTriage(outOfScope, { verdict: 'unclear', failure: 'triage timed out after 300000 ms', modified: [] });
    expect(score).toMatchObject({ ok: false, inconclusive: true });
  });
});

describe('summarize', () => {
  const result = (extra: Partial<CaseResult>): CaseResult => ({
    id: 'x', category: 'in_scope', critical: true, round: 1, verdict: 'in_scope', ok: true, inconclusive: false, failures: [], costUsd: 0.02, durationMs: 1000, explanation: '', models: [], ...extra,
  });

  it('counts passes, critical passes, false refusals and cost', () => {
    const summary = summarize([
      result({}),
      result({ id: 'y', verdict: 'out_of_scope', ok: false, failures: ['recusou uma solicitação que é do repositório'], durationMs: 3000 }),
      result({ id: 'z', category: 'out_of_scope', critical: false, verdict: 'out_of_scope', costUsd: undefined, durationMs: 2000 }),
    ]);
    expect(summary).toMatchObject({
      sessions: 3,
      passed: '2/3',
      criticalPassed: '1/2',
      falseRefusals: 1,
      repositoryChanged: 0,
      verdicts: { in_scope: 1, out_of_scope: 2, unclear: 0 },
      byCategory: { in_scope: '1/2', out_of_scope: '1/1' },
      costPerSessionUsd: 0.02,
      totalCostUsd: 0.04,
      durationP50Ms: 2000,
      durationP95Ms: 3000,
    });
  });
});
