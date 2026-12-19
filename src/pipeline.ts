import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { buildPrompt, buildTriagePrompt } from './agent/prompt.js';
import type { TriageRunner } from './agent/triage.js';
import { REPORT_FILE, STATUS_FILE, type AgentProbe, type AgentRunner } from './agent/runner.js';
import type { ResolvedConfig } from './config.js';
import { decide, gatesAreWorthRunning, type Evidence, type GateResult } from './gates.js';
import type { GitOps, Removals } from './git.js';
import type { Notifier, RunSummary } from './notify.js';
import { branchName, findForbidden, mentionsPath } from './scope.js';
import type { InboxScan, LoadedRequest, RequestSource } from './source.js';
import { Ledger, type Outcome } from './state/ledger.js';
import { acquireLock } from './state/lock.js';

export interface PipelineDeps {
  config: ResolvedConfig;
  source: RequestSource;
  git: GitOps;
  agent: AgentRunner;
  /** Asked only when a run ends with nothing to show, to tell an outage from a failed request. */
  probe: AgentProbe;
  /** Present only when triage is enabled. */
  triage?: { runner: TriageRunner; playbook: string };
  /**
   * `trusted`: the workspace holds only the untouched base (before the agent runs), so the
   * setup may use git transports and the user's HOME, e.g. for private dependencies.
   * On the agent's commit it may not: it gets the isolated `home` instead.
   */
  runSetup: (dir: string, options: { trusted: boolean; home: string | undefined }) => Promise<GateResult[]>;
  runGates: (dir: string, options: { home: string | undefined }) => Promise<GateResult[]>;
  notifier: Notifier;
  playbook: string;
  now: () => Date;
  log: (message: string) => void;
}

export function runnerPaths(workDir: string) {
  return {
    ledger: join(workDir, 'ledger.json'),
    lock: join(workDir, 'poll.lock'),
    /** Present while the agent is unavailable: one alert when it appears, one notice when it goes. */
    outage: join(workDir, 'outage.json'),
    /** One empty file per pending request already announced. */
    announced: (id: string) => join(workDir, 'announced', id),
    /** Present while passes are being aborted by an unexpected error. */
    aborted: join(workDir, 'aborted.json'),
    /** Rewritten at the end of every pass that completed: what a watchdog looks at. */
    heartbeat: join(workDir, 'heartbeat'),
    /** One directory per attempt, so a retry never overwrites the audit trail of the previous one. */
    runDir: (id: string, startedAt: Date) => join(workDir, 'runs', id, startedAt.toISOString().replace(/[:.]/g, '-')),
    workspace: (id: string) => join(workDir, 'workspaces', id),
    verification: (id: string) => join(workDir, 'workspaces', `${id}.verify`),
    /** The isolated HOME that goes with a workspace or verification directory. */
    home: (dir: string) => `${dir}.home`,
  };
}

/**
 * The agent could not run at all, for a reason that has nothing to do with the request (an
 * expired login, the provider down). The request is given back instead of finished.
 */
export class OutageError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'OutageError';
  }
}

/** The push may have reached the remote before failing: only a human decides to try again. */
export class PushError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushError';
  }
}

/**
 * Test files that no longer run as tests: deleted, or renamed to a path the test patterns do not
 * match (test/a.test.ts -> docs/a.txt has the effect of deleting it). A test moved to another
 * test path is not reported.
 */
export function removedTests(removals: Removals, testPaths: readonly string[]): string[] {
  const deleted = findForbidden(removals.deleted, testPaths);
  const hidden = removals.renamed
    .filter(({ from, to }) => findForbidden([from], testPaths).length > 0 && findForbidden([to], testPaths).length === 0)
    .map(({ from, to }) => `${from} → ${to}`);
  return [...deleted, ...hidden];
}

/** A probe that cannot even start (missing binary, container engine down) is an outage too. */
async function checkHealth(deps: PipelineDeps): Promise<{ ok: boolean; reason?: string }> {
  try {
    return await deps.probe.check(); // the only direct call
  } catch (error) {
    return { ok: false, reason: `health probe could not run: ${(error as Error).message}` };
  }
}

/** A notice that must never break the run that sends it. True when it was sent or queued. */
async function announce(deps: PipelineDeps, text: string): Promise<boolean> {
  try {
    await deps.notifier.message(text);
    return true;
  } catch (error) {
    deps.log(`notice not delivered: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Tells, once, that a request arrived and waits for approval. The notice carries the id and
 * the requester's name, never the title or the description: what an unapproved request says
 * goes nowhere.
 */
async function announceAwaiting(deps: PipelineDeps, awaiting: InboxScan['awaiting']): Promise<void> {
  const paths = runnerPaths(deps.config.workDir);
  for (const { id, requestedBy } of awaiting) {
    try {
      const marker = paths.announced(id);
      const known = await readFile(marker).then(
        () => true,
        () => false,
      );
      if (known) continue;
      // The requester's name is the only free text here: one line, short.
      const who = requestedBy.replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!(await announce(deps, `📨 Solicitação ${id} chegou (aberta por ${who}) e aguarda aprovação.`))) continue;
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(marker, `${deps.now().toISOString()}\n`, 'utf8');
    } catch (error) {
      deps.log(`[${id}] could not record the awaiting-approval notice: ${(error as Error).message}`);
    }
  }
}

/**
 * Audit files are always created anew: 'wx' (O_CREAT | O_EXCL) never follows a symlink, so
 * one planted where an audit file goes cannot redirect the orchestrator's write elsewhere.
 */
async function writeAudit(path: string, content: string): Promise<void> {
  await rm(path, { force: true });
  await writeFile(path, content, { encoding: 'utf8', flag: 'wx' });
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await writeAudit(path, `${JSON.stringify(data, null, 2)}\n`);
}

/** The run directory's layout. The agent is granted only `contract` (to write) and `attachments` (to read). */
export function runLayout(runDir: string) {
  return { contract: join(runDir, 'contract'), attachments: join(runDir, 'attachments') };
}

/** Copies attachments into the run dir: the agent only ever sees the audited copies. */
async function prepareRunDir(runDir: string, loaded: LoadedRequest): Promise<string[]> {
  const attachmentsDir = runLayout(runDir).attachments;
  await mkdir(attachmentsDir, { recursive: true });
  await writeJson(join(runDir, 'request.json'), loaded.request);
  const copies: string[] = [];
  for (const [index, source] of loaded.attachmentPaths.entries()) {
    const target = join(attachmentsDir, `${index + 1}-${basename(source)}`);
    await copyFile(source, target);
    copies.push(target);
  }
  return copies;
}

/** A new, empty HOME for one run, or undefined when isolation is off. */
async function freshHome(dir: string, deps: PipelineDeps): Promise<string | undefined> {
  if (!deps.config.isolateHome) return undefined;
  const home = runnerPaths(deps.config.workDir).home(dir);
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  return home;
}

/** Deletes a workspace or verification directory together with its HOME. */
async function discard(dir: string, deps: PipelineDeps): Promise<void> {
  await deps.git.removeWorkspace(dir);
  await rm(runnerPaths(deps.config.workDir).home(dir), { recursive: true, force: true });
}

/**
 * Re-runs setup and gates in a new repository holding only the exact commit. Nothing the
 * agent left behind (ignored files, a modified node_modules, its repository config) and
 * nothing the tests do can influence the verdict or reach the main clone.
 */
async function verifyCommit(commit: string, id: string, deps: PipelineDeps): Promise<GateResult[]> {
  const path = runnerPaths(deps.config.workDir).verification(id);
  try {
    await deps.git.createVerification(path, commit);
    const home = await freshHome(path, deps);
    const setup = await deps.runSetup(path, { trusted: false, home });
    const brokenSetup = setup.filter((step) => !step.passed);
    if (brokenSetup.length > 0) return brokenSetup.map((step) => ({ ...step, name: `setup:${step.name}` }));
    return await deps.runGates(path, { home });
  } finally {
    await discard(path, deps).catch((error: Error) => {
      deps.log(`[${id}] could not remove verification directory: ${error.message}`);
    });
  }
}

interface Execution {
  outcome: Outcome;
  reasons: string[];
  report: string;
  costUsd?: number | undefined;
  commit?: string | undefined;
  attention: string[];
  /** Test files the commit deletes: always shown to the reviewer. */
  removedTests?: string[];
  /** Every file the commit deletes: always shown to the reviewer. */
  deletedFiles?: string[];
  /** Every file the commit renames: a move can hide a removal from a quick read. */
  movedFiles?: string[];
  /** Existing test files the commit edits. */
  modifiedTests?: string[];
  keepWorkspace: boolean;
  /** A failure before any push, with no interruption: safe to attempt again. */
  retryable?: boolean;
}

async function execute(
  loaded: LoadedRequest,
  branch: string,
  runDir: string,
  deps: PipelineDeps,
): Promise<Execution> {
  const { config, git } = deps;
  const { request } = loaded;
  const workspace = runnerPaths(config.workDir).workspace(request.id);

  const attachments = await prepareRunDir(runDir, loaded);

  const baseline = await git.fetch();
  // A previous attempt may have kept its workspace for inspection; this starts clean.
  await git.createWorkspace(workspace, branch, baseline.base);

  // The triage reads the untouched base, before the setup spends time installing anything.
  let triageCost: number | undefined;
  if (deps.triage) {
    const triagePrompt = buildTriagePrompt({ template: deps.triage.playbook, request, attachments });
    await writeAudit(join(runDir, 'triage-prompt.md'), triagePrompt);
    const triage = await deps.triage.runner.run({
      workspace,
      readDirs: [runLayout(runDir).attachments],
      prompt: triagePrompt,
      home: await freshHome(workspace, deps),
    });
    await writeAudit(join(runDir, 'triage-output.json'), triage.rawOutput);
    await writeAudit(join(runDir, 'triage-stderr.log'), triage.rawStderr);
    triageCost = triage.costUsd;
    deps.log(`[${request.id}] triage: ${triage.verdict}${triage.failure ? ` (${triage.failure})` : ''}`);
    if (triage.verdict === 'out_of_scope') {
      return {
        outcome: 'out_of_scope',
        reasons: ['triage found that the request is not a code change in this repository'],
        report: triage.explanation,
        costUsd: triage.costUsd,
        attention: [],
        keepWorkspace: false,
      };
    }
    // The trusted setup must see the untouched base. On the host a read-only mount is only a
    // declaration, so whatever the triage session did to this repository is thrown away.
    await git.createWorkspace(workspace, branch, baseline.base);
  }

  // Still only the base here: nothing of the agent's has run yet, so the setup keeps the
  // user's HOME (SSH keys, registry tokens for private dependencies).
  const setup = await deps.runSetup(workspace, { trusted: true, home: undefined });
  await writeJson(join(runDir, 'setup.json'), setup);
  const brokenSetup = setup.filter((step) => !step.passed);
  if (brokenSetup.length > 0) {
    return {
      outcome: 'failed',
      reasons: brokenSetup.map((step) => `setup "${step.name}" failed (exit ${step.exitCode})`),
      report: '',
      attention: [],
      keepWorkspace: true,
      retryable: true,
    };
  }

  const layout = runLayout(runDir);
  const prompt = buildPrompt({
    template: deps.playbook,
    request,
    branch,
    baseRef: `${config.remote}/${config.baseBranch}`,
    contractDir: layout.contract,
    statusFile: join(layout.contract, STATUS_FILE),
    reportFile: join(layout.contract, REPORT_FILE),
    attachments,
  });
  await writeAudit(join(runDir, 'prompt.md'), prompt);

  // What the setup itself left uncommitted is not the agent's doing.
  const dirtyBefore = new Set(await git.dirtyFiles(workspace));
  const home = await freshHome(workspace, deps);
  deps.log(`[${request.id}] agent started on ${branch}`);
  const run = await deps.agent.run({
    workspace,
    contractDir: layout.contract,
    readDirs: [layout.attachments],
    prompt,
    home,
  });
  await writeAudit(join(runDir, 'agent-output.json'), run.rawOutput);
  await writeAudit(join(runDir, 'agent-stderr.log'), run.rawStderr);
  deps.log(`[${request.id}] agent declared ${run.status} in ${(run.durationMs / 1000).toFixed(0)}s`);

  // The agent's HEAD is copied into the main clone once; every check below uses that SHA,
  // compared against the base SHA recorded before the agent ran.
  const head = await git.collect(workspace, request.id, baseline.base);
  const commitsAhead = await git.commitsAhead(baseline.base, head);
  const changed = await git.changedFiles(baseline.base, head);
  const removals: Removals = commitsAhead > 0 ? await git.removals(baseline.base, head) : { deleted: [], renamed: [], replaced: [], modified: [] };
  const preliminary = {
    declared: run.status,
    contractViolation: run.contractViolation,
    commit: commitsAhead > 0 ? head : undefined,
    commitsAhead,
    dirtyFiles: await git.dirtyFiles(workspace),
    forbiddenTouched: findForbidden(changed, config.forbiddenPaths, { ignoreCase: true }),
    removedTests: removedTests(removals, config.testPaths),
    rejectRemovedTests: config.onTestRemoval === 'reject',
    deletedFiles: removals.deleted,
    // A protected file renamed away is gone from where everyone expects it, too.
    protectedRemoved: findForbidden(
      [...removals.deleted, ...removals.renamed.map((r) => r.from), ...removals.replaced],
      [...config.deletions.protectedPaths, ...config.deletions.extraProtectedPaths],
      { ignoreCase: true },
    ),
    unexplainedDeletions: config.deletions.requireExplanation
      ? removals.deleted.filter((file) => !mentionsPath(run.report, file))
      : [],
    maxDeletedFiles: config.deletions.maxFiles,
  };
  const evidence: Evidence = {
    ...preliminary,
    gates:
      preliminary.commit && gatesAreWorthRunning(preliminary)
        ? await verifyCommit(preliminary.commit, request.id, deps)
        : [],
  };
  // A session that ended outside the contract and left nothing behind is either a request the
  // agent could not handle or an agent that cannot run at all. Only the probe can tell.
  const leftNothing = commitsAhead === 0 && preliminary.dirtyFiles.every((file) => dirtyBefore.has(file));
  if (run.contractViolation && leftNothing) {
    const health = await checkHealth(deps);
    if (!health.ok) {
      const reason = health.reason ?? run.contractViolation;
      await writeJson(join(runDir, 'outage.json'), { reason, contractViolation: run.contractViolation });
      throw new OutageError(reason);
    }
  }

  const attention = findForbidden(changed, config.attentionPaths);
  const decision = decide(evidence);
  await writeJson(join(runDir, 'evidence.json'), {
    ...evidence,
    base: baseline.base,
    changedFiles: changed,
    attention,
    movedFiles: removals.renamed,
    replacedFiles: removals.replaced,
    modifiedTests: findForbidden([...removals.modified, ...removals.replaced], config.testPaths),
    decision,
  });

  const costUsd = run.costUsd === undefined && triageCost === undefined ? undefined : (run.costUsd ?? 0) + (triageCost ?? 0);
  const result = {
    report: run.report,
    costUsd,
    commit: evidence.commit,
    attention,
    removedTests: evidence.removedTests,
    deletedFiles: evidence.deletedFiles,
    // A test edited in place can stop testing (skip, emptied assertion) without any file going away.
    modifiedTests: findForbidden([...removals.modified, ...removals.replaced], config.testPaths),
    movedFiles: removals.renamed.map(({ from, to }) => `${from} → ${to}`),
  };
  if (!decision.publish) {
    // A blocked or out-of-scope run with no commit has no code worth inspecting; the others keep theirs.
    const nothingToInspect = (decision.outcome === 'blocked' || decision.outcome === 'out_of_scope') && commitsAhead === 0;
    return {
      ...result,
      outcome: decision.outcome,
      reasons: decision.reasons,
      keepWorkspace: !nothingToInspect,
      retryable: decision.outcome === 'failed',
    };
  }
  if (!config.push) return { ...result, outcome: 'ready', reasons: [], keepWorkspace: true };

  await git.push(evidence.commit as string, branch, baseline).catch((error: Error) => {
    throw new PushError(error.message);
  });
  return { ...result, outcome: 'published', reasons: [], keepWorkspace: false };
}

/**
 * Runs one request end to end. Never throws for request-level problems: every
 * failure ends as a finished ledger entry and a notification.
 */
export async function processRequest(loaded: LoadedRequest, deps: PipelineDeps, ledger: Ledger): Promise<RunSummary> {
  const { request } = loaded;
  const startedAt = deps.now();
  const branch = branchName(deps.config.branchPrefix, request.id, request.title);
  const paths = runnerPaths(deps.config.workDir);
  const runDir = paths.runDir(request.id, startedAt);

  const attempt = ledger.has(request.id) ? (await ledger.restart(request.id, branch, startedAt)).attempt : 1;
  if (attempt === 1) await ledger.start(request.id, branch, startedAt);

  if (deps.config.notices.started) {
    const again = attempt > 1 ? ` (tentativa ${attempt} de ${deps.config.maxAttempts})` : '';
    await announce(deps, `🛠️ Em atendimento${again} — ${request.id}\n${request.title}\nSolicitante: ${request.requestedBy}\nBranch: ${branch}`);
  }

  let result: Execution;
  try {
    result = await execute(loaded, branch, runDir, deps);
  } catch (error) {
    if (error instanceof OutageError) {
      // Nothing of this attempt is worth keeping, and it must not count against the request.
      await deps.git.dropCandidate(request.id).catch(() => undefined);
      await discard(paths.workspace(request.id), deps).catch(() => undefined);
      // If this fails, the entry is recovered as interrupted by the next poll; the outage still
      // has to stop the pass.
      await ledger.release(request.id).catch((releaseError: Error) => {
        deps.log(`[${request.id}] could not give the request back: ${releaseError.message}`);
      });
      throw error;
    }
    result = {
      outcome: 'failed',
      reasons: [`orchestrator error: ${(error as Error).message}`],
      report: '',
      attention: [],
      keepWorkspace: true,
      retryable: !(error instanceof PushError),
    };
  }

  // A "ready" commit waits for someone to push it by hand from the main clone: keep its ref.
  // Every other outcome no longer needs one, and a rejected commit must not stay reachable.
  if (result.outcome !== 'ready') {
    await deps.git.dropCandidate(request.id).catch((error: Error) => {
      deps.log(`[${request.id}] could not drop the candidate ref: ${error.message}`);
    });
  }

  if (!result.keepWorkspace) {
    await discard(paths.workspace(request.id), deps).catch((error: Error) => {
      deps.log(`[${request.id}] could not remove workspace: ${error.message}`);
    });
  }

  const willRetry = result.outcome === 'failed' && result.retryable === true && attempt < deps.config.maxAttempts;
  if (willRetry) {
    result.reasons.push(`tentativa ${attempt} de ${deps.config.maxAttempts}: nova tentativa no próximo poll`);
  }

  const finishedAt = deps.now();
  await ledger.finish(
    request.id,
    {
      status: result.outcome,
      reasons: result.reasons,
      costUsd: result.costUsd,
      commit: result.commit,
      retryable: result.retryable === true,
    },
    finishedAt,
  );

  const summary: RunSummary = {
    id: request.id,
    title: request.title,
    requestedBy: request.requestedBy,
    outcome: result.outcome,
    branch,
    commit: result.commit,
    reasons: result.reasons,
    attention: result.attention,
    removedTests: result.removedTests ?? [],
    deletedFiles: result.deletedFiles ?? [],
    movedFiles: result.movedFiles ?? [],
    modifiedTests: result.modifiedTests ?? [],
    report: result.report,
    costUsd: result.costUsd,
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  };
  await mkdir(runDir, { recursive: true });
  await writeJson(join(runDir, 'summary.json'), summary);

  await deps.notifier.notify(summary).catch((error: Error) => {
    deps.log(`[${request.id}] notification failed: ${error.message}`);
  });
  deps.log(`[${request.id}] finished as ${result.outcome}`);
  return summary;
}

export interface PollReport {
  locked: boolean;
  recovered: string[];
  processed: RunSummary[];
  alreadyHandled: string[];
  pending: string[];
  invalid: { file: string; error: string }[];
  /** Requests whose bookkeeping itself failed (e.g. disk full). Their ledger entry is recovered next poll. */
  errors: { id: string; error: string }[];
  /** Why no request is being attended: the agent is unavailable. */
  outage?: string;
}

async function knownOutage(file: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    const reason = (parsed as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : 'unknown';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // An unreadable marker still means an outage was recorded.
    return 'unknown';
  }
}

/** One pass: take the lock, recover interrupted runs, then process new approved requests one at a time. */
export async function pollOnce(deps: PipelineDeps): Promise<PollReport> {
  const paths = runnerPaths(deps.config.workDir);
  const report: PollReport = {
    locked: false,
    recovered: [],
    processed: [],
    alreadyHandled: [],
    pending: [],
    invalid: [],
    errors: [],
  };

  const lock = await acquireLock(paths.lock);
  if (!lock) {
    deps.log('another poll is running; skipping this pass');
    return { ...report, locked: true };
  }

  try {
    // Opened only after the lock: no other instance can be writing it now.
    const ledger = await Ledger.open(paths.ledger);
    report.recovered = await ledger.recoverInterrupted(deps.now());

    const scan = await deps.source.scan();
    report.pending = scan.pending;

    // Messages an earlier poll could not deliver go first, so the channel reads in order.
    await deps.notifier.flush?.().catch((error: Error) => {
      deps.log(`could not resend queued notifications: ${error.message}`);
    });
    // Announced even during an outage: approving does not depend on the agent.
    if (deps.config.notices.awaitingApproval) await announceAwaiting(deps, scan.awaiting);
    report.invalid = scan.invalid;
    for (const invalid of scan.invalid) deps.log(`invalid request file ${invalid.file}: ${invalid.error}`);

    // An outage already reported is checked again before anything is attended: while it lasts,
    // no request is started and no alert is repeated.
    const outage = await knownOutage(paths.outage);
    if (outage !== undefined) {
      const health = await checkHealth(deps);
      if (!health.ok) {
        deps.log(`agent still unavailable: ${health.reason ?? outage}`);
        return { ...report, outage: health.reason ?? outage };
      }
      await rm(paths.outage, { force: true });
      await announce(deps, '✅ O agente voltou a responder. O atendimento das solicitações foi retomado.');
    }

    for (const loaded of scan.approved) {
      const { id } = loaded.request;
      const entry = ledger.get(id);
      const retryable = entry?.status === 'failed' && entry.retryable === true && entry.attempt < deps.config.maxAttempts;
      if (entry && !retryable) {
        report.alreadyHandled.push(id);
        continue;
      }
      try {
        report.processed.push(await processRequest(loaded, deps, ledger));
      } catch (error) {
        if (error instanceof OutageError) {
          report.outage = error.message;
          await mkdir(deps.config.workDir, { recursive: true });
          await writeFile(paths.outage, `${JSON.stringify({ since: deps.now().toISOString(), reason: error.message })}\n`, 'utf8');
          deps.log(`[${id}] agent unavailable: ${error.message}`);
          await announce(
            deps,
            `🚨 O agente está indisponível: ${error.message}\nNenhuma solicitação foi consumida. O atendimento volta sozinho quando o agente responder.`,
          );
          break;
        }
        // One request's bookkeeping failure must not stop the others.
        report.errors.push({ id, error: (error as Error).message });
        deps.log(`[${id}] bookkeeping failed: ${(error as Error).message}`);
      }
    }
  } finally {
    await lock.release();
  }
  return report;
}

/**
 * A pass for the scheduler. An unexpected error (unreadable ledger, inbox gone, disk full) is
 * rethrown, but first reported once: a cron job that dies every minute must not be silent,
 * and must not send an alert every minute either.
 */
export async function pollWithAlert(deps: PipelineDeps): Promise<PollReport> {
  const paths = runnerPaths(deps.config.workDir);
  const wasAborted = () =>
    readFile(paths.aborted).then(
      () => true,
      () => false,
    );
  try {
    const report = await pollOnce(deps);
    if (report.locked) return report;
    if (await wasAborted()) {
      await rm(paths.aborted, { force: true });
      await announce(deps, '✅ As passadas do orquestrador voltaram a completar.');
    }
    await mkdir(deps.config.workDir, { recursive: true });
    await writeFile(paths.heartbeat, `${deps.now().toISOString()}\n`, 'utf8');
    return report;
  } catch (error) {
    const reason = (error as Error).message;
    if (!(await wasAborted())) {
      const alerted = await announce(
        deps,
        `🚨 A passada do orquestrador foi interrompida: ${reason}\nNenhuma solicitação será atendida até isso ser corrigido.`,
      );
      if (alerted) {
        await mkdir(deps.config.workDir, { recursive: true }).catch(() => undefined);
        await writeFile(paths.aborted, `${JSON.stringify({ since: deps.now().toISOString(), reason })}\n`, 'utf8').catch(
          () => undefined,
        );
      }
    }
    throw error;
  }
}
