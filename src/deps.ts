import { readFile } from 'node:fs/promises';
import { createAgentProbe, createAgentRunner } from './agent/runner.js';
import { createTriageRunner } from './agent/triage.js';
import type { ResolvedConfig } from './config.js';
import { exec } from './exec.js';
import { runCommands } from './gates.js';
import { createGit } from './git.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { containerIsolation } from './container.js';
import { hostIsolation, type Isolation } from './isolation.js';
import { ConsoleNotifier, TelegramNotifier, type Notifier } from './notify.js';
import { OutboxNotifier } from './outbox.js';
import type { PipelineDeps } from './pipeline.js';
import { FileRequestSource } from './source.js';

function createNotifier(config: ResolvedConfig): Notifier {
  if (config.notifier.type === 'console') return new ConsoleNotifier();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('notifier "telegram" requires the TELEGRAM_BOT_TOKEN environment variable');
  return new TelegramNotifier(token, config.notifier.chatId);
}

/**
 * How Claude Code authenticates without a ~/.claude of its own. Passed to the agent only when
 * its HOME is isolated: with the user's HOME, a stored subscription login must keep winning
 * over an API key that happens to be in the environment.
 */
export const CLAUDE_AUTH_VARIABLES = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

export function agentPassEnv(config: ResolvedConfig): string[] {
  const extra = config.isolateHome ? CLAUDE_AUTH_VARIABLES : [];
  return [...new Set([...config.agent.passEnv, ...extra])];
}

export async function createIsolation(config: ResolvedConfig, host: Isolation): Promise<Isolation> {
  if (config.isolation.mode === 'none') return host;
  const getuid = process.getuid?.bind(process);
  const getgid = process.getgid?.bind(process);
  if (!getuid || !getgid) throw new Error('isolation "container" needs a POSIX host (uid/gid)');
  if (getuid() === 0) throw new Error('isolation "container" refuses to run as root: run the orchestrator as a regular user');
  // The image check and the identity files wait for the first container, under the poll lock.
  return containerIsolation(exec, config.isolation, {
    uid: getuid(),
    gid: getgid(),
    identityDir: join(config.workDir, 'container'),
    label: createHash('sha256').update(config.workDir).digest('hex').slice(0, 16),
  });
}

/** Wires the real implementations. Tests build PipelineDeps by hand instead. */
export async function createDefaultDeps(config: ResolvedConfig): Promise<PipelineDeps> {
  const host = hostIsolation(exec);
  const isolation = await createIsolation(config, host);
  const agentSettings = { ...config.agent, passEnv: agentPassEnv(config), remote: config.remote };
  const probeDir = join(config.workDir, 'probe');
  const log = (message: string) => console.error(`${new Date().toISOString()} ${message}`);
  return {
    config,
    source: new FileRequestSource(config.inboxDir),
    git: createGit(exec, config, isolation),
    agent: createAgentRunner(isolation, agentSettings),
    probe: createAgentProbe(isolation, {
      ...agentSettings,
      dir: probeDir,
      home: config.isolateHome ? `${probeDir}.home` : undefined,
      probeTimeoutMs: config.agent.probeTimeoutMs,
    }),
    ...(config.triage.enabled
      ? {
          triage: {
            runner: createTriageRunner(isolation, {
              command: config.agent.command,
              args: config.triage.args,
              timeoutMs: config.triage.timeoutMs,
              remote: config.remote,
              passEnv: agentSettings.passEnv,
            }),
            playbook: await readFile(config.triage.playbook, 'utf8'),
          },
        }
      : {}),
    // The trusted setup runs on the untouched base, before the agent: on the host, with git transports.
    runSetup: (dir, { trusted, home }) =>
      runCommands(trusted ? host : isolation, config.setup, dir, {
        remote: config.remote,
        network: 'setup',
        allowGitTransport: trusted,
        home,
      }),
    runGates: (dir, { home }) => runCommands(isolation, config.gates, dir, { remote: config.remote, network: 'gates', home }),
    notifier: new OutboxNotifier(createNotifier(config), join(config.workDir, 'outbox'), () => new Date(), log),
    playbook: await readFile(config.agent.playbook, 'utf8'),
    now: () => new Date(),
    log,
  };
}
