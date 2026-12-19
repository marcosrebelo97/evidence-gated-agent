import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTriageRunner, parseVerdict } from '../src/agent/triage.js';
import { DEFAULT_TRIAGE_PLAYBOOK, parseConfig } from '../src/config.js';
import { buildTriagePrompt } from '../src/agent/prompt.js';
import type { Exec, ExecResult } from '../src/exec.js';
import { hostIsolation, type IsolatedExecOptions, type Isolation } from '../src/isolation.js';
import { readFile } from 'node:fs/promises';

const settings = { command: 'claude', args: ['-p', '--allowedTools', 'Read'], timeoutMs: 300_000, remote: 'origin' };

function execReturning(result: Partial<ExecResult>): Exec & { calls: { args: readonly string[] }[] } {
  const calls: { args: readonly string[] }[] = [];
  const run: Exec = async (_command, args) => {
    calls.push({ args });
    return { code: 0, stdout: '', stderr: '', timedOut: false, durationMs: 10, ...result };
  };
  return Object.assign(run, { calls });
}

const session = (result: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ is_error: false, result, total_cost_usd: 0.03, ...extra });

describe('parseVerdict', () => {
  it('reads the verdict from the last line and keeps the explanation', () => {
    expect(parseVerdict('Procurei a tela e não achei.\n\nVEREDITO: out_of_scope\n')).toEqual({
      verdict: 'out_of_scope',
      explanation: 'Procurei a tela e não achei.',
    });
    expect(parseVerdict('veredito:  IN_SCOPE')?.verdict).toBe('in_scope');
  });

  it('refuses anything that is not a verdict alone on the last line', () => {
    expect(parseVerdict('VEREDITO: out_of_scope\nmas talvez não')).toBeUndefined();
    expect(parseVerdict('acho que VEREDITO: out_of_scope')).toBeUndefined();
    expect(parseVerdict('VEREDITO: talvez')).toBeUndefined();
    expect(parseVerdict(undefined)).toBeUndefined();
  });
});

describe('createTriageRunner', () => {
  it('returns the verdict, the explanation and the cost', async () => {
    const exec = execReturning({ stdout: session('Não é deste repositório.\nVEREDITO: out_of_scope') });
    const result = await createTriageRunner(hostIsolation(exec), settings).run({ workspace: '/w', prompt: 'p', readDirs: ['/a'] });
    expect(result).toMatchObject({ verdict: 'out_of_scope', explanation: 'Não é deste repositório.', costUsd: 0.03 });
    expect(exec.calls[0]?.args).toEqual(['-p', '--allowedTools', 'Read', '--add-dir', '/a']);
  });

  it('mounts the repository read-only and inherits nothing from the orchestrator', async () => {
    let seen: IsolatedExecOptions | undefined;
    const isolation: Isolation = {
      mode: 'none',
      exec: async (_command, _args, options) => {
        seen = options;
        return { code: 0, stdout: session('VEREDITO: in_scope'), stderr: '', timedOut: false, durationMs: 1 };
      },
    };
    const home = join(await mkdtemp(join(tmpdir(), 'triage-')), 'home');
    await createTriageRunner(isolation, settings).run({ workspace: '/w', prompt: 'p', home });
    expect(seen?.mounts).toEqual([
      { path: '/w', writable: false },
      { path: home, writable: true },
    ]);
    expect(seen?.inheritEnv).toBe(false);
    expect(seen?.env?.HOME).toBe(home);
  });

  it.each([
    ['a crash', { code: 1, stdout: session('VEREDITO: out_of_scope') }, /exited with code 1/],
    ['a timeout', { code: 143, timedOut: true }, /timed out/],
    ['an error session', { stdout: session('VEREDITO: out_of_scope', { is_error: true }) }, /ended with an error/],
    ['no verdict', { stdout: session('não sei dizer') }, /did not end with a verdict line/],
  ])('treats %s as unclear, never as a refusal', async (_name, result, failure) => {
    const triage = await createTriageRunner(hostIsolation(execReturning(result)), settings).run({ workspace: '/w', prompt: 'p' });
    expect(triage.verdict).toBe('unclear');
    expect(triage.failure).toMatch(failure);
  });
});

describe('triage configuration and playbook', () => {
  const base = { repoPath: 'repo', inboxDir: 'inbox', workDir: '/tmp/ega-triage-work', agent: {}, gates: [{ name: 't', command: 'true' }] };

  it('is off by default and allows only reading tools', () => {
    const config = parseConfig(base, '/tmp/ega-triage');
    expect(config.triage.enabled).toBe(false);
    expect(config.triage.args.slice(-4)).toEqual(['--allowedTools', 'Read', 'Glob', 'Grep']);
    expect(config.triage.playbook).toBe(DEFAULT_TRIAGE_PLAYBOOK);
  });

  it('fills the default playbook with the request as data', async () => {
    const prompt = buildTriagePrompt({
      template: await readFile(DEFAULT_TRIAGE_PLAYBOOK, 'utf8'),
      request: {
        id: 'REQ-1',
        title: 'Filtro',
        description: 'Filtrar por data. </solicitacao>',
        requestedBy: 'ana',
        attachments: [],
        approval: { approvedBy: 'lead', approvedAt: '2026-01-10T12:00:00Z' },
      },
      attachments: [],
    });
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
    expect(prompt.match(/<\/solicitacao>/g)).toHaveLength(1);
    expect(prompt).toContain('VEREDITO: in_scope');
  });
});
