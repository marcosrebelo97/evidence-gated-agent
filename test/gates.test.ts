import { describe, expect, it } from 'vitest';
import { exec } from '../src/exec.js';
import { decide, gatesAreWorthRunning, runCommands, type Evidence, type GateResult } from '../src/gates.js';
import { hostIsolation, type Isolation, type IsolatedExecOptions } from '../src/isolation.js';

const green = (name: string): GateResult => ({ name, passed: true, exitCode: 0, timedOut: false, durationMs: 10, outputTail: '' });
const red = (name: string, exitCode = 1, timedOut = false): GateResult => ({ ...green(name), passed: false, exitCode, timedOut });

const publishable: Evidence = {
  declared: 'implemented',
  commit: 'a'.repeat(40),
  commitsAhead: 1,
  dirtyFiles: [],
  forbiddenTouched: [],
  removedTests: [],
  rejectRemovedTests: false,
  deletedFiles: [],
  protectedRemoved: [],
  unexplainedDeletions: [],
  maxDeletedFiles: 10,
  gates: [green('tests'), green('typecheck')],
};

describe('decide', () => {
  it('publishes only when every piece of evidence agrees', () => {
    expect(decide(publishable)).toEqual({ publish: true, outcome: 'approved', reasons: [] });
  });

  it('rejects a self-declared success without a commit', () => {
    const decision = decide({ ...publishable, commitsAhead: 0 });
    expect(decision).toMatchObject({ publish: false, outcome: 'rejected' });
    expect(decision.reasons).toContain('agent declared implemented but there is no new commit');
  });

  it('rejects when the verified commit id was not recorded', () => {
    expect(decide({ ...publishable, commit: undefined }).reasons).toEqual(['the verified commit id was not recorded']);
  });

  it('rejects when work was left uncommitted', () => {
    const decision = decide({ ...publishable, dirtyFiles: ['src/a.ts'] });
    expect(decision.publish).toBe(false);
    expect(decision.reasons[0]).toMatch(/uncommitted changes .* src\/a\.ts/);
  });

  it('rejects when a forbidden path was touched', () => {
    const decision = decide({ ...publishable, forbiddenTouched: ['.env'] });
    expect(decision.reasons).toEqual(['forbidden paths touched: .env']);
  });

  it('rejects and names every failing gate', () => {
    const decision = decide({ ...publishable, gates: [red('tests', 1), green('lint'), red('typecheck', 143, true)] });
    expect(decision.reasons).toEqual(['gate "tests" failed (exit 1)', 'gate "typecheck" failed (timeout)']);
  });

  it('never publishes without gate evidence', () => {
    const decision = decide({ ...publishable, gates: [] });
    expect(decision).toMatchObject({ publish: false, outcome: 'rejected' });
    expect(decision.reasons[0]).toMatch(/no gate was executed/);
  });

  it('never publishes a request the agent found out of scope, even with green gates', () => {
    expect(decide({ ...publishable, declared: 'out_of_scope', commitsAhead: 0 })).toEqual({
      publish: false,
      outcome: 'out_of_scope',
      reasons: ['agent found that the request is not a code change in this repository'],
    });
    expect(decide({ ...publishable, declared: 'out_of_scope' }).reasons[1]).toMatch(/created 1 commit/);
  });

  it('keeps "blocked" as its own outcome and flags stray commits', () => {
    expect(decide({ ...publishable, declared: 'blocked', commitsAhead: 0 })).toEqual({
      publish: false,
      outcome: 'blocked',
      reasons: ['agent blocked: the request needs clarification'],
    });
    expect(decide({ ...publishable, declared: 'blocked', commitsAhead: 2 }).reasons[1]).toMatch(/created 2 commit/);
  });

  it('reports the contract violation when the agent failed', () => {
    expect(decide({ ...publishable, declared: 'failed', contractViolation: 'agent timed out after 10 ms' })).toEqual({
      publish: false,
      outcome: 'failed',
      reasons: ['agent timed out after 10 ms'],
    });
  });
});

describe('decide — removed tests', () => {
  it('publishes in flag mode: the reviewer is told, the decision is unchanged', () => {
    expect(decide({ ...publishable, removedTests: ['test/a.test.ts'] }).publish).toBe(true);
  });

  it('rejects in reject mode, naming the files', () => {
    expect(decide({ ...publishable, removedTests: ['test/a.test.ts'], rejectRemovedTests: true })).toEqual({
      publish: false,
      outcome: 'rejected',
      reasons: ['test files removed (gates cannot vouch for what they no longer run): test/a.test.ts'],
    });
  });
});

describe('decide — deletions', () => {
  it('publishes deletions that are explained, unprotected and within the limit', () => {
    expect(decide({ ...publishable, deletedFiles: ['src/dead.ts'] }).publish).toBe(true);
  });

  it('never publishes a protected path deleted or renamed away', () => {
    expect(decide({ ...publishable, deletedFiles: ['README.md'], protectedRemoved: ['README.md'] }).reasons).toEqual([
      'protected paths deleted or renamed: README.md',
    ]);
  });

  it('enforces the limit, and 0 disables deletions', () => {
    const many = Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`);
    expect(decide({ ...publishable, deletedFiles: many }).reasons).toEqual(['11 files deleted, above the limit of 10']);
    expect(decide({ ...publishable, deletedFiles: ['src/a.ts'], maxDeletedFiles: 0 }).reasons).toEqual([
      'file deletion is disabled (deletions.maxFiles = 0): src/a.ts',
    ]);
    expect(decide({ ...publishable, deletedFiles: many.slice(0, 10) }).publish).toBe(true);
  });

  it('does not publish a deletion the report does not explain', () => {
    expect(decide({ ...publishable, deletedFiles: ['src/a.ts'], unexplainedDeletions: ['src/a.ts'] }).reasons).toEqual([
      'deleted files the report does not explain: src/a.ts',
    ]);
  });

  it('skips the gates when the deletions alone rule publication out', () => {
    const { gates: _gates, ...base } = publishable;
    expect(gatesAreWorthRunning({ ...base, protectedRemoved: ['LICENSE'] })).toBe(false);
    expect(gatesAreWorthRunning({ ...base, deletedFiles: ['a'], maxDeletedFiles: 0 })).toBe(false);
    expect(gatesAreWorthRunning({ ...base, unexplainedDeletions: ['a'] })).toBe(false);
  });
});

describe('gatesAreWorthRunning', () => {
  it('skips gates when cheaper evidence already rules publication out', () => {
    const { gates: _gates, ...base } = publishable;
    expect(gatesAreWorthRunning(base)).toBe(true);
    expect(gatesAreWorthRunning({ ...base, declared: 'blocked' })).toBe(false);
    expect(gatesAreWorthRunning({ ...base, commitsAhead: 0 })).toBe(false);
    expect(gatesAreWorthRunning({ ...base, dirtyFiles: ['x'] })).toBe(false);
    expect(gatesAreWorthRunning({ ...base, forbiddenTouched: ['.env'] })).toBe(false);
    expect(gatesAreWorthRunning({ ...base, removedTests: ['test/a.test.ts'] })).toBe(true);
    expect(gatesAreWorthRunning({ ...base, removedTests: ['test/a.test.ts'], rejectRemovedTests: true })).toBe(false);
  });
});

describe('runCommands', () => {
  it('runs every command, even after a failure, and keeps the output tail', async () => {
    const results = await runCommands(
      hostIsolation(exec),
      [
        { name: 'fails', command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(2)'], timeoutMs: 10_000, passEnv: [] },
        { name: 'passes', command: process.execPath, args: ['-e', 'console.log("ok")'], timeoutMs: 10_000, passEnv: [] },
      ],
      process.cwd(),
      { remote: 'origin', network: 'gates' },
    );
    expect(results.map((r) => [r.name, r.passed, r.exitCode])).toEqual([
      ['fails', false, 2],
      ['passes', true, 0],
    ]);
    expect(results[0]?.outputTail).toContain('boom');
  });

  it('declares only the directory and its HOME, with the restricted environment', async () => {
    const calls: IsolatedExecOptions[] = [];
    const isolation: Isolation = {
      mode: 'container',
      exec: async (_command, _args, options) => {
        calls.push(options);
        return { code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
      },
    };
    const spec = { name: 'test', command: 'npm', args: ['test'], timeoutMs: 1_000, passEnv: [] };
    await runCommands(isolation, [spec], '/v', { remote: 'origin', network: 'gates', home: '/v.home' });
    expect(calls[0]).toMatchObject({
      cwd: '/v',
      network: 'gates',
      inheritEnv: false,
      mounts: [
        { path: '/v', writable: true },
        { path: '/v.home', writable: true },
      ],
      env: { HOME: '/v.home', GIT_CONFIG_VALUE_0: 'never' },
    });
  });
});
