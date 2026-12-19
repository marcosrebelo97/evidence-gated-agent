import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { slugify } from './scope.js';

const commandSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().default(10 * 60_000),
  /** Environment variables this command needs beyond the sandbox baseline (e.g. a registry token). */
  passEnv: z.array(z.string().min(1)).default([]),
});

export type CommandSpec = z.infer<typeof commandSchema>;

/**
 * Paths no commit may delete or rename away, whatever the request says: what identifies and
 * licenses the project, how it is built and released, and the history of the database schema
 * (a deleted migration breaks every database it was never applied to).
 */
export const DEFAULT_PROTECTED_PATHS = [
  'README*',
  'LICENSE*',
  'COPYING*',
  'NOTICE*',
  'SECURITY*',
  'CHANGELOG*',
  'CODEOWNERS',
  'CLAUDE.md',
  'AGENTS.md',
  '.gitignore',
  '.gitattributes',
  '.github/**',
  '.husky/**',
  '.claude/**',
  '.gitmodules',
  '.gitlab-ci.yml',
  'Makefile',
  'Dockerfile*',
  'docker-compose*.yml',
  'compose*.yml',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'poetry.lock',
  'Pipfile.lock',
  'requirements*.txt',
  'Gemfile.lock',
  'composer.lock',
  'pom.xml',
  'build.gradle*',
  '**/prisma/schema.prisma',
  '**/migrations/**',
  '**/migration/**',
  '**/db/migrate/**',
  '**/alembic/versions/**',
  '**/db/changelog/**',
];

const notifierSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('console') }),
  // The bot token is read from TELEGRAM_BOT_TOKEN, never from the config file.
  z.object({ type: z.literal('telegram'), chatId: z.string().min(1) }),
]);

/** A docker network by name. Never `host`: the container would reach every service on the host's localhost. */
const networkName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'network must be a docker network name')
  .refine((name) => name !== 'host', 'the host network is not allowed');

const isolationSchema = z
  .discriminatedUnion('mode', [
    z.object({ mode: z.literal('none') }),
    z.object({
      mode: z.literal('container'),
      engine: z.literal('docker').default('docker'),
      /** Built locally from docker/runner.Dockerfile; never pulled during a run. */
      image: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/, 'image must be a docker image reference')
        .default('evidence-gated-agent-runner'),
      network: z
        .object({
          /** The agent needs the Anthropic API. */
          agent: networkName.default('bridge'),
          /** The setup on the agent's commit installs dependencies. */
          setup: networkName.default('bridge'),
          /** The gates run tests the agent wrote: no network unless the project needs it. */
          gates: networkName.default('none'),
        })
        .default({ agent: 'bridge', setup: 'bridge', gates: 'none' }),
      memory: z.string().regex(/^[1-9][0-9]*[kmg]?$/i, 'memory like "4g"').default('4g'),
      pids: z.number().int().positive().default(1024),
    }),
  ])
  .default({ mode: 'none' });

export type IsolationConfig = z.infer<typeof isolationSchema>;

export const configSchema = z.object({
  /** Main clone of the target repository. The agent never works in it: each run gets its own repository. */
  repoPath: z.string().min(1),
  remote: z.string().min(1).default('origin'),
  baseBranch: z.string().min(1).default('main'),
  branchPrefix: z
    .string()
    .regex(/^[a-z0-9][a-z0-9/_-]*\/$/, 'branchPrefix must end with "/"')
    .default('agent/'),
  /** Where approved requests are read from (file source). */
  inboxDir: z.string().min(1),
  /**
   * Ledger, lock, run artifacts, agent repositories and their HOMEs. Defaults to a per-repository folder under
   * ~/.local/state. Never inside repoPath or this orchestrator: Claude Code reads CLAUDE.md
   * from parent directories, so the agent would pick up the wrong instructions.
   */
  workDir: z.string().min(1).optional(),
  /** Glob patterns the agent must never touch. Without "/", they match the file name anywhere. */
  forbiddenPaths: z.array(z.string().min(1)).default(['.env', '.env.*']),
  /**
   * Allowed, but flagged to the reviewer: files that define how the gates behave
   * (scripts, test config) or how agents work. The agent can legitimately change them,
   * and that is exactly why a human should look.
   */
  attentionPaths: z
    .array(z.string().min(1))
    .default([
      'package.json',
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      '*.config.*',
      'tsconfig*.json',
      '.husky/**',
      '.github/**',
      '.claude/**',
      'CLAUDE.md',
      // An edited migration that some database already ran leaves schemas that differ silently.
      '**/migrations/**',
      '**/migration/**',
      '**/db/migrate/**',
      '**/alembic/versions/**',
      '**/db/changelog/**',
      '**/prisma/schema.prisma',
      // Files that can switch tests off without touching a test file.
      'pytest.ini',
      'pyproject.toml',
      'setup.cfg',
      'conftest.py',
      '.mocharc*',
    ]),
  /**
   * Give the agent, the setup and the gates a fresh, empty HOME per run. On by default:
   * otherwise they read and can write the dotfiles of the user running the poll.
   * Claude Code then authenticates through ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN
   * (created with `claude setup-token`), which are passed to the agent automatically.
   */
  isolateHome: z.boolean().default(true),
  /**
   * Where the agent, the setup and gates on its commit, and git inside its repository run.
   * `none`: on the host, as the same user, with the restricted environment. `container`:
   * each command in a fresh container that sees only the directories it needs.
   */
  isolation: isolationSchema,
  /** Runs in the fresh workspace before the agent (e.g. dependency install). */
  setup: z.array(commandSchema).default([]),
  agent: z.object({
    command: z.string().min(1).default('claude'),
    args: z
      .array(z.string())
      .default(['-p', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config']),
    timeoutMs: z.number().int().positive().default(30 * 60_000),
    /** How long the health probe waits before calling the agent unavailable. */
    probeTimeoutMs: z.number().int().positive().default(60_000),
    /**
     * Variables the agent needs beyond the sandbox baseline. With isolateHome, ANTHROPIC_API_KEY
     * and CLAUDE_CODE_OAUTH_TOKEN are added automatically; other providers (Bedrock, Vertex) go here.
     */
    passEnv: z.array(z.string().min(1)).default([]),
    playbook: z.string().min(1).optional(),
    /** Author of the agent's commits. Required in practice: an isolated HOME has no git identity. */
    gitAuthor: z
      .object({ name: z.string().min(1), email: z.string().min(3) })
      .default({ name: 'evidence-gated-agent', email: 'evidence-gated-agent@users.noreply.invalid' }),
  }),
  /**
   * A short read-only session before the agent: is this request a code change in this
   * repository? Off by default. It uses `agent.command` with its own arguments, which should
   * allow reading only.
   */
  triage: z
    .object({
      enabled: z.boolean().default(false),
      args: z
        .array(z.string())
        .default([
          '-p',
          '--output-format',
          'json',
          '--setting-sources',
          'project',
          '--strict-mcp-config',
          '--allowedTools',
          'Read',
          'Glob',
          'Grep',
        ]),
      timeoutMs: z.number().int().positive().default(5 * 60_000),
      playbook: z.string().min(1).optional(),
    })
    .default({
      enabled: false,
      args: ['-p', '--output-format', 'json', '--setting-sources', 'project', '--strict-mcp-config', '--allowedTools', 'Read', 'Glob', 'Grep'],
      timeoutMs: 5 * 60_000,
    }),
  /**
   * Test files, as glob patterns. Gates prove the suite is green, not that it still tests
   * anything: an empty suite passes. A commit that deletes one of these files is always
   * flagged to the reviewer; with `onTestRemoval: "reject"`, it is not published.
   */
  testPaths: z
    .array(z.string().min(1))
    .default(['**/test/**', '**/tests/**', '**/__tests__/**', '*.test.*', '*.spec.*', '*_test.*', '*_spec.*', 'test_*.*']),
  onTestRemoval: z.enum(['flag', 'reject']).default('flag'),
  /**
   * Limits on the files a commit deletes. Deleting is allowed (dead code goes away), but every
   * deletion is shown to the reviewer, and a commit is not published if it deletes a protected
   * path, deletes more files than maxFiles (0 disables deletions), or deletes a file its
   * report does not name.
   */
  deletions: z
    .object({
      maxFiles: z.number().int().min(0).max(1_000).default(10),
      /** Replaces the default list: set it only to drop a default. To add paths, use extraProtectedPaths. */
      protectedPaths: z.array(z.string().min(1)).default(DEFAULT_PROTECTED_PATHS),
      /** Added to protectedPaths. */
      extraProtectedPaths: z.array(z.string().min(1)).default([]),
      requireExplanation: z.boolean().default(true),
    })
    .default({ maxFiles: 10, protectedPaths: DEFAULT_PROTECTED_PATHS, extraProtectedPaths: [], requireExplanation: true }),
  /** Re-run by the orchestrator after the agent finishes. Publication requires all of them green. */
  gates: z.array(commandSchema).min(1, 'at least one gate is required: nothing is published without evidence'),
  push: z.boolean().default(true),
  /**
   * How many times a request that ended as "failed" is attempted, counting the first. 1 keeps
   * the original rule: nothing is retried without `retry <id>`. An outage is not an attempt.
   */
  maxAttempts: z.number().int().min(1).max(5).default(1),
  notifier: notifierSchema.default({ type: 'console' }),
  /** Notices besides the outcome of each run. Both off by default. */
  notices: z
    .object({
      /** One notice when a request starts being attended. */
      started: z.boolean().default(false),
      /** One notice, once, for a request that arrived and still waits for approval. */
      awaitingApproval: z.boolean().default(false),
    })
    .default({ started: false, awaitingApproval: false }),
});

export type AgentConfig = z.infer<typeof configSchema>;

/** Config with every path made absolute. */
export type ResolvedConfig = Omit<AgentConfig, 'workDir'> & {
  workDir: string;
  agent: AgentConfig['agent'] & { playbook: string };
  triage: AgentConfig['triage'] & { playbook: string };
};

export const ORCHESTRATOR_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_PLAYBOOK = join(ORCHESTRATOR_ROOT, 'playbook', 'agent-playbook.md');
export const DEFAULT_TRIAGE_PLAYBOOK = join(ORCHESTRATOR_ROOT, 'playbook', 'triage-playbook.md');

export function defaultWorkDir(repoPath: string, home = homedir()): string {
  const id = createHash('sha256').update(repoPath).digest('hex').slice(0, 8);
  return join(home, '.local', 'state', 'evidence-gated-agent', `${slugify(basename(repoPath))}-${id}`);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function parseConfig(raw: unknown, baseDir: string): ResolvedConfig {
  const config = configSchema.parse(raw);
  const repoPath = resolve(baseDir, config.repoPath);
  const workDir = config.workDir ? resolve(baseDir, config.workDir) : defaultWorkDir(repoPath);

  if (isInside(repoPath, workDir)) {
    throw new Error(`workDir (${workDir}) must be outside repoPath: agent repositories cannot live inside the repository`);
  }
  if (isInside(ORCHESTRATOR_ROOT, workDir)) {
    throw new Error(
      `workDir (${workDir}) must be outside the orchestrator: the agent would load the orchestrator's CLAUDE.md`,
    );
  }

  if (config.isolation.mode === 'container' && !config.isolateHome) {
    throw new Error("isolation \"container\" requires isolateHome: the user's HOME is never mounted into a container");
  }

  return {
    ...config,
    repoPath,
    inboxDir: resolve(baseDir, config.inboxDir),
    workDir,
    agent: {
      ...config.agent,
      playbook: config.agent.playbook ? resolve(baseDir, config.agent.playbook) : DEFAULT_PLAYBOOK,
    },
    triage: {
      ...config.triage,
      playbook: config.triage.playbook ? resolve(baseDir, config.triage.playbook) : DEFAULT_TRIAGE_PLAYBOOK,
    },
  };
}

export async function loadConfig(file: string): Promise<ResolvedConfig> {
  const absolute = resolve(file);
  const raw: unknown = JSON.parse(await readFile(absolute, 'utf8'));
  return parseConfig(raw, dirname(absolute));
}
