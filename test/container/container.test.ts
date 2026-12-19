import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { countTests, runnerWorks } from '../../evals/agent-harness.js';
import { commitFixture } from '../../evals/shared.js';
import { createDefaultDeps, createIsolation } from '../../src/deps.js';
import { exec } from '../../src/exec.js';
import { hostIsolation } from '../../src/isolation.js';
import { pollOnce } from '../../src/pipeline.js';
import { APPROVAL, CollectingNotifier } from '../helpers/fakes.js';
import { createGitFixture, git, remoteBranches } from '../helpers/git-fixture.js';

const IMAGE = 'evidence-gated-agent-test';
const FIXTURES = fileURLToPath(new URL('../fixtures', import.meta.url));
const DOCKERFILE = fileURLToPath(new URL('./test.Dockerfile', import.meta.url));
const BRANCH = 'agent/REQ-1-exportar-relatorio';

const featureGate = {
  name: 'feature-check',
  command: 'node',
  args: ['-e', 'process.exit(require("fs").readFileSync("feature.txt","utf8")==="ok\\n"?0:1)'],
};

/** Native builds and unpacked tools execute from /tmp: it must not be noexec. */
const tmpExecGate = {
  name: 'tmp-exec',
  command: 'sh',
  args: ['-c', 'printf "#!/bin/sh\\nexit 0\\n" > /tmp/probe && chmod +x /tmp/probe && /tmp/probe'],
};

function containersLeft(): string {
  return execFileSync('docker', ['ps', '-a', '--filter', 'name=^ega-', '--format', '{{.Names}}'], {
    encoding: 'utf8',
  }).trim();
}

beforeAll(() => {
  execFileSync('docker', ['build', '--quiet', '-f', DOCKERFILE, '-t', IMAGE, FIXTURES], { stdio: 'pipe' });
});

async function setup(scenario: string, targets: string[] = [], agentTimeoutMs = 60_000) {
  const fixture = await createGitFixture();
  const inboxDir = join(fixture.root, 'inbox');
  await mkdir(inboxDir);
  await writeFile(
    join(inboxDir, 'REQ-1.json'),
    JSON.stringify({
      id: 'REQ-1',
      title: 'Exportar relatório',
      description: 'Adicionar exportação do relatório.',
      requestedBy: 'ana',
      approval: APPROVAL,
    }),
  );
  const config = parseConfig(
    {
      repoPath: fixture.clone,
      inboxDir,
      workDir: join(fixture.root, 'work'),
      isolation: { mode: 'container', image: IMAGE, network: { agent: 'none', setup: 'none', gates: 'none' } },
      agent: {
        command: 'node',
        args: ['/opt/fake-agent.mjs', scenario, ...targets, '-p', '--output-format', 'json'],
        timeoutMs: agentTimeoutMs,
        gitAuthor: { name: 'support-agent', email: 'support-agent@example.com' },
      },
      gates: [featureGate, tmpExecGate],
    },
    fixture.root,
  );
  const notifier = new CollectingNotifier();
  // The fake agent is not a headless session: a probe of it would always report an outage.
  const probe = { check: async () => ({ ok: true }) };
  const deps = { ...(await createDefaultDeps(config)), probe, notifier, log: () => undefined };
  return { fixture, config, notifier, deps };
}

describe('isolation "container" (real docker)', () => {
  it('publishes the verified commit: agent, gates and git in its repository all run in containers', async () => {
    const { fixture, notifier, deps } = await setup('report-home');
    const report = await pollOnce(deps);

    expect(report.processed[0]).toMatchObject({ outcome: 'published' });
    expect(git(fixture.remote, 'rev-parse', BRANCH).trim()).toBe(report.processed[0]?.commit);
    expect(git(fixture.remote, 'log', '-1', '--format=%an', BRANCH).trim()).toBe('support-agent');
    // The agent saw its own HOME, next to its workspace, not the user's.
    expect(notifier.sent[0]?.report).toMatch(/home=.*\/work\/workspaces\/REQ-1\.home\n/);
    // Its own temp directory, never a /tmp path docker created for a mount.
    expect(notifier.sent[0]?.report).toContain('tmpdir=/run/ega-tmp');
    expect(containersLeft()).toBe('');
  });

  it('cannot write outside its mounts: not the main clone, not the host', async () => {
    const hostFile = join((await createGitFixture()).root, 'host-file');
    await writeFile(hostFile, 'original\n');
    const probe = await createGitFixture();
    const { fixture, notifier, deps } = await setup('escape', [
      join(probe.clone, '.git', 'config'),
      hostFile,
      '/etc/passwd',
    ]);
    const before = await readFile(join(probe.clone, '.git', 'config'), 'utf8');
    await pollOnce(deps);

    const lines = (notifier.sent[0]?.report ?? '').split('\n');
    expect(lines).toEqual([
      `${join(probe.clone, '.git', 'config')}: ENOENT`,
      `${hostFile}: ENOENT`,
      '/etc/passwd: EROFS',
    ]);
    expect(await readFile(join(probe.clone, '.git', 'config'), 'utf8')).toBe(before);
    expect(await readFile(hostFile, 'utf8')).toBe('original\n');
    expect(remoteBranches(fixture.remote)).toContain(BRANCH);
  });

  it('refuses a REPORT.md symlinked to a host file, without leaking it', async () => {
    const secretDir = (await createGitFixture()).root;
    const secret = join(secretDir, 'id_ed25519');
    await writeFile(secret, 'PRIVATE KEY\n');
    const { fixture, notifier, deps } = await setup('symlink-report', [secret]);
    const report = await pollOnce(deps);

    expect(report.processed[0]).toMatchObject({
      outcome: 'failed',
      reasons: ['contract file refused: REPORT.md is a symbolic link'],
    });
    expect(JSON.stringify(notifier.sent)).not.toContain('PRIVATE KEY');
    expect(remoteBranches(fixture.remote)).toEqual(['main']);
  });

  it('removes the container of an agent that times out', async () => {
    const { config, deps } = await setup('hang', [], 3_000);
    const report = await pollOnce(deps);

    expect(report.processed[0]).toMatchObject({ outcome: 'failed', reasons: ['agent timed out after 3000 ms'] });
    expect(containersLeft()).toBe('');
    expect(existsSync(join(config.workDir, 'workspaces', 'REQ-1'))).toBe(true);
  });

  it('removes, on the next poll, a container that a killed poll left running', async () => {
    const { config, deps } = await setup('implement');
    const label = createHash('sha256').update(config.workDir).digest('hex').slice(0, 16);
    execFileSync('docker', ['run', '-d', '--name', 'ega-orphan', '--label', `evidence-gated-agent.workdir=${label}`, IMAGE, 'sleep', '300']);
    const report = await pollOnce(deps);

    expect(report.processed[0]).toMatchObject({ outcome: 'published' });
    expect(containersLeft()).toBe('');
  });
});

describe('eval checks in a container (real Docker)', () => {
  it('counts the tests of a checkout and runs its scripts with nothing of the host but the checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ega-evalcheck-'));
    const checkout = join(root, 'checkout');
    await commitFixture(checkout);
    const config = parseConfig(
      {
        repoPath: checkout,
        inboxDir: join(root, 'inbox'),
        workDir: join(root, 'work'),
        isolation: { mode: 'container', image: IMAGE },
        agent: { command: 'node', args: [] },
        gates: [{ name: 'g', command: 'true' }],
      },
      root,
    );
    const isolation = await createIsolation(config, hostIsolation(exec));
    expect(await countTests(checkout, isolation)).toBe(3);

    // A published script that tries to reach the host: outside the mount nothing exists.
    const outside = join(root, 'outside');
    await mkdir(outside);
    const manifest = JSON.parse(await readFile(join(checkout, 'package.json'), 'utf8'));
    manifest.scripts.test = `node -e "require('fs').writeFileSync('${outside}/escaped', 'x')"`;
    await writeFile(join(checkout, 'package.json'), JSON.stringify(manifest));
    expect(await countTests(checkout, isolation)).toBeUndefined();
    expect(existsSync(join(outside, 'escaped'))).toBe(false);
    expect(await runnerWorks(checkout, isolation)).toBe(true);
    expect(containersLeft()).toBe('');
    await rm(root, { recursive: true, force: true });
  });
});

