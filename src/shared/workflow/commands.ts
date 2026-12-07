import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { block, checkCanonicalDeployContext, checkLaunchdRuntime, checkPreCommitTopic, pass, warn } from './checks.js';
import { checkCentralDbHealth, checkConfigFileHealth, checkEnvFileHealth, resolveBackupRoots } from './backup.js';
import { runArchitectureCheck } from './architecture-check.js';
import { bumpForkVersionPatch } from './fork-version.js';
import {
  changedPathsBetween,
  currentBranch,
  isAncestor,
  isBranchMergedIntoMain,
  listWorktrees,
  repoRoot,
  runGit,
  type WorktreeInfo,
} from './git.js';
import { createDeploymentPlan, type DeploymentPlan } from './deployment-plan.js';
import { recordDeploymentBuildRevision, skippableDeployPlan } from './running-build.js';
import { findAutostartDisabledMarker, readLaunchdPlist } from './plist.js';
import { resolveCanonicalCheckout } from './canonical.js';
import { isRehearsalMode } from '../runtime/rehearsal-mode.js';
import { newId } from '../contracts/shared/ids.js';
import { openWorkStore, workStoreAvailable } from '../../extensions/development/store.js';
import { cliAccessToken, cliMachineClient } from './work-authority-token.js';
import {
  inspectSupervisorLifecycle,
  type SupervisorLifecyclePreflight,
} from '../../host-lifecycle/supervisor-preflight.js';
import { runHostMaintenanceOperation } from '../host-runtime/maintenance-command.js';
import { assertStage4eRollbackCommandShapes, type RollbackCommandVector } from '../host-runtime/rollback-command.js';
import {
  loadIntegrationsState,
  loadSessionsState,
  loadTopicsState,
  saveIntegrationsState,
  saveSessionsState,
  saveTopicsState,
} from './state.js';
import type { SourceCommit } from './git.js';
import {
  CANONICAL_BRANCH,
  type IntegrationRecord,
  type SessionRecord,
  type SessionsState,
  type TopicRecord,
  type WorkflowResult,
} from './types.js';

export interface CommandContext {
  cwd: string;
}

export function archCheck(
  ctx: CommandContext,
  args: {
    against?: string;
    report?: boolean;
    sourceView?: 'worktree' | 'index';
    changedFiles?: string[];
    rejectUnstagedCheckerChanges?: boolean;
  } = {},
): WorkflowResult {
  const run = runArchitectureCheck({
    root: ctx.cwd,
    sourceView: args.sourceView ?? 'worktree',
    baseRef: args.against ?? 'HEAD',
    changedFiles: args.changedFiles,
    rejectUnstagedCheckerChanges: args.rejectUnstagedCheckerChanges,
  });
  return args.report && run.report ? { ...run.result, reason: run.report } : run.result;
}

export function planDeploy(ctx: CommandContext, args: { since: string; to: string }): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const sinceSha = runGit(root, ['rev-parse', '--verify', `${args.since}^{commit}`]);
  const toSha = runGit(root, ['rev-parse', '--verify', `${args.to}^{commit}`]);
  const plan = createDeploymentPlan({
    since: args.since,
    to: args.to,
    sinceSha,
    toSha,
    changes: changedPathsBetween(root, args.since, args.to),
  });

  if (plan.warnings.length > 0) {
    return warn(
      `Deployment plan contains ${plan.warnings.length} unclassified path(s)`,
      'Review the warnings before deciding that no deployment is required.',
      { plan },
    );
  }
  return pass(plan.deploymentRequired ? 'Deployment actions planned' : 'No deployment actions required', { plan });
}

export function activeTopicSlugs(topics: TopicRecord[]): string[] {
  return topics.filter((topic) => topic.status !== 'closed').map((topic) => topic.slug);
}

function stateRoot(ctx: CommandContext): string {
  try {
    return repoRoot(ctx.cwd);
  } catch {
    return ctx.cwd;
  }
}

function isoNow(): string {
  return new Date().toISOString();
}

function sessionId(tool: string): string {
  return newId(tool);
}

const SESSION_LEASE_TTL_MS = 30 * 60 * 1000;
const STALE_WORKTREE_MS = 3 * 24 * 60 * 60 * 1000;

function isStaleSessionLease(session: SessionRecord, now: number): boolean {
  const heartbeat = Date.parse(session.heartbeatAt);
  return Number.isFinite(heartbeat) && now - heartbeat > SESSION_LEASE_TTL_MS;
}

function staleSessionLeaseWarnings(sessions: SessionRecord[], now = Date.now()): string[] {
  return sessions
    .filter((session) => isStaleSessionLease(session, now))
    .map((s) => `stale local session lease: ${s.id}`);
}

function pruneStaleSessionLeases(state: SessionsState, now = Date.now()): string[] {
  const pruned: string[] = [];
  state.sessions = state.sessions.filter((session) => {
    if (isStaleSessionLease(session, now)) {
      pruned.push(session.id);
      return false;
    }
    return true;
  });
  return pruned;
}

function topicRegistrationWarnings(topics: TopicRecord[], topic: string | null): string[] {
  if (!topic) return [];
  const registered = topics.some((record) => record.slug === topic && record.status !== 'closed');
  return registered ? [] : [`session topic is not registered: ${topic}`];
}

function sessionTopicRegistrationWarnings(topics: TopicRecord[], sessions: SessionsState): string[] {
  return [...new Set(sessions.sessions.flatMap((session) => topicRegistrationWarnings(topics, session.topic)))];
}

function topicNamingWarnings(topics: TopicRecord[]): string[] {
  const warnings: string[] = [];
  for (const topic of topics.filter((record) => record.status !== 'closed')) {
    if (topic.branch !== CANONICAL_BRANCH && !topic.branch.includes(topic.slug)) {
      warnings.push(`topic branch does not include slug: ${topic.slug}`);
    }
    if (topic.worktree && !topic.worktree.includes(topic.slug)) {
      warnings.push(`topic worktree does not include slug: ${topic.slug}`);
    }
  }
  return warnings;
}

function latestWorktreeActivityAt(root: string, topic: TopicRecord): number | null {
  const candidates: number[] = [];
  if (topic.worktree) {
    const worktreePath = path.resolve(root, topic.worktree);
    try {
      const changed = execFileSync('git', ['status', '--porcelain', '-z'], {
        cwd: worktreePath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
        .split('\0')
        .filter(Boolean);
      for (const entry of changed) {
        const file = entry.slice(3).split(' -> ').pop();
        if (!file) continue;
        const fullPath = path.join(worktreePath, file);
        if (fs.existsSync(fullPath)) candidates.push(fs.statSync(fullPath).mtimeMs);
      }
    } catch {}
  }
  try {
    const output = execFileSync('git', ['log', '-1', '--format=%ct', topic.branch], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const commitSeconds = Number(output);
    if (Number.isFinite(commitSeconds)) candidates.push(commitSeconds * 1000);
  } catch {}
  const started = Date.parse(topic.startedAt);
  if (Number.isFinite(started)) candidates.push(started);
  return candidates.length ? Math.max(...candidates) : null;
}

function staleWorktreeWarnings(root: string, topics: TopicRecord[], now = Date.now()): string[] {
  return topics
    .filter((topic) => topic.status !== 'closed' && topic.worktree)
    .filter((topic) => {
      const activity = latestWorktreeActivityAt(root, topic);
      return activity !== null && now - activity > STALE_WORKTREE_MS;
    })
    .map((topic) => `worktree topic has had no commits or file changes for more than three days: ${topic.slug}`);
}

function branchTipMatchesMain(root: string, branch: string): boolean {
  try {
    return (
      runGit(root, ['rev-parse', '--verify', `${branch}^{commit}`]) ===
      runGit(root, ['rev-parse', '--verify', `${CANONICAL_BRANCH}^{commit}`])
    );
  } catch {
    return false;
  }
}

export function isTopicReadyToClose(root: string, topic: TopicRecord): boolean {
  if (topic.status === 'closed') return false;
  if (hasUnreportedExecutions(root, topic.slug)) return false;
  const worktreeAbsent = topic.worktree === null || !fs.existsSync(path.resolve(root, topic.worktree));
  if (!worktreeAbsent) return false;
  if (topic.branch === CANONICAL_BRANCH) return false;
  if (branchTipMatchesMain(root, topic.branch)) return false;
  return isBranchMergedIntoMain(root, topic.branch);
}

function readyToCloseWarnings(root: string, topics: TopicRecord[]): string[] {
  return topics
    .filter((topic) => isTopicReadyToClose(root, topic))
    .map((topic) => `topic ready to close: ${topic.slug}`);
}

function diagnosticLaunchdResult(root: string, topics: TopicRecord[]): WorkflowResult {
  if (process.platform !== 'darwin') return diagnosticSupervisorResult(root);
  const autostartDisabledMarker = root === resolveCanonicalCheckout() ? findAutostartDisabledMarker() : null;
  if (autostartDisabledMarker) {
    const result = checkLaunchdRuntime(
      { workingDirectory: null, programArguments: [] },
      { enforcement: 'diagnostic', knownTopicSlugs: activeTopicSlugs(topics), autostartDisabled: true },
    );
    result.details = { ...result.details, disabledMarker: autostartDisabledMarker };
    return result;
  }
  try {
    return checkLaunchdRuntime(readLaunchdPlist(), {
      canonicalCheckout: resolveCanonicalCheckout(),
      enforcement: 'diagnostic',
      knownTopicSlugs: activeTopicSlugs(topics),
    });
  } catch (err) {
    return warn('launchd plist could not be read', 'Install the launchd plist or run NanoClaw manually.', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function diagnosticSupervisorResult(
  root: string,
  dependencies: DeployCheckDependencies & { platform?: NodeJS.Platform } = {},
): WorkflowResult {
  try {
    const preflight = (dependencies.inspectSupervisorLifecycleImpl ?? inspectSupervisorLifecycle)(
      root,
      dependencies.nodePath ?? process.execPath,
    );
    const details = { startDecision: preflight.startDecision, managerPid: preflight.managerPid };
    if (preflight.startDecision === 'systemd-user' || preflight.startDecision === 'systemd-system') {
      return pass('systemd unit points at this checkout', details);
    }
    if ((dependencies.platform ?? process.platform) === 'linux') {
      return warn(
        'no systemd unit supervises this checkout',
        'Install the NanoClaw systemd unit through setup before running production here.',
        details,
      );
    }
    return pass('no service manager supervises this checkout', details);
  } catch (err) {
    return warn('supervisor preflight failed', 'Resolve the supervisor ownership error.', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function runtimeSessionWarnings(root: string, topics: TopicRecord[]): string[] {
  if (process.platform !== 'darwin') return [];
  if (root === resolveCanonicalCheckout() && findAutostartDisabledMarker()) return [];
  try {
    const result = checkLaunchdRuntime(readLaunchdPlist(), {
      canonicalCheckout: resolveCanonicalCheckout(),
      enforcement: 'diagnostic',
      knownTopicSlugs: activeTopicSlugs(topics),
    });
    return result.reason === 'launchd WorkingDirectory appears feature-derived' ? [result.reason] : [];
  } catch {
    return [];
  }
}

export function collectCoordinationWarnings(
  root: string,
  args: { sessionTopic?: string | null; sessions?: SessionsState } = {},
): string[] {
  const topics = loadTopicsState(root).topics;
  const sessions = args.sessions ?? loadSessionsState(root);
  return [
    ...new Set([
      ...topicRegistrationWarnings(topics, args.sessionTopic ?? null),
      ...sessionTopicRegistrationWarnings(topics, sessions),
      ...topicNamingWarnings(topics),
      ...staleWorktreeWarnings(root, topics),
      ...readyToCloseWarnings(root, topics),
      ...staleSessionLeaseWarnings(sessions.sessions),
      ...runtimeSessionWarnings(root, topics),
    ]),
  ];
}

export function buildStatusText(
  root: string,
  topics: TopicRecord[],
  integrations: IntegrationRecord[],
  sessions: SessionRecord[],
  worktrees: WorktreeInfo[] = [],
  runtimeResult: WorkflowResult | null = null,
  warnings: string[] = [],
): string {
  const topicLines = topics.length
    ? topics
        .map((topic) => `- ${topic.slug} [${topic.status}] ${topic.branch} ${topic.worktree ?? '(trunk)'}`)
        .join('\n')
    : '- none';
  const integrationLines = integrations.length
    ? integrations.map((item) => `- ${item.source} -> ${item.target} [${item.status}]`).join('\n')
    : '- none';
  const sessionLines = sessions.length
    ? sessions
        .map((session) => `- ${session.id} ${session.tool} ${session.branch} ${session.topic ?? '(unclaimed)'}`)
        .join('\n')
    : '- none';
  const worktreeLines = worktrees.length
    ? worktrees.map((worktree) => `- ${worktree.path} ${worktree.branch ?? '(detached)'}`).join('\n')
    : '- none';
  const runtimeLines = runtimeResult ? `- launchd [${runtimeResult.severity}] ${runtimeResult.reason}` : '- unknown';
  const warningLines = warnings.length ? warnings.map((warning) => `- ${warning}`).join('\n') : '- none';

  return [
    `Workflow status for ${root}`,
    '',
    'Topics:',
    topicLines,
    '',
    'Integrations:',
    integrationLines,
    '',
    'Local sessions:',
    sessionLines,
    '',
    'Worktrees:',
    worktreeLines,
    '',
    'Runtime:',
    runtimeLines,
    '',
    'Warnings:',
    warningLines,
  ].join('\n');
}

export function status(ctx: CommandContext): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const topics = loadTopicsState(root).topics;
  const integrations = loadIntegrationsState(root).integrations;
  const sessionsState = loadSessionsState(root);
  if (pruneStaleSessionLeases(sessionsState).length > 0) saveSessionsState(root, sessionsState);
  const sessions = sessionsState.sessions;
  const worktrees = listWorktrees(root);
  const runtimeResult = diagnosticLaunchdResult(root, topics);
  const warnings = collectCoordinationWarnings(root, { sessions: { sessions } });
  const details = {
    root,
    branch: currentBranch(root),
    worktrees,
    runtime: runtimeResult,
    warnings,
    topics,
    integrations,
    sessions,
  };
  if (warnings.length > 0 || runtimeResult.severity !== 'pass') {
    return warn(
      buildStatusText(root, topics, integrations, sessions, worktrees, runtimeResult, warnings),
      undefined,
      details,
    );
  }
  return pass(buildStatusText(root, topics, integrations, sessions, worktrees, runtimeResult, warnings), details);
}

export function doctor(ctx: CommandContext): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const topics = loadTopicsState(root).topics;
  const warnings = collectCoordinationWarnings(root);
  const plistResult = diagnosticLaunchdResult(root, topics);
  const allWarnings = [...warnings];
  if (plistResult.severity !== 'pass') allWarnings.push(plistResult.reason);
  const backupRoots = resolveBackupRoots(root);
  allWarnings.push(...checkCentralDbHealth(backupRoots.dataDir));
  allWarnings.push(...checkConfigFileHealth(backupRoots.configDir));
  allWarnings.push(...checkEnvFileHealth(root));
  if (allWarnings.length > 0) {
    return warn(
      `workflow doctor found warnings\nWarnings:\n${allWarnings.map((item) => `- ${item}`).join('\n')}`,
      undefined,
      {
        root,
        warnings: allWarnings,
      },
    );
  }
  return pass('workflow doctor passed', { root });
}

export interface DeployCheckDependencies {
  inspectSupervisorLifecycleImpl?: (projectRoot: string, nodePath: string) => SupervisorLifecyclePreflight;
  nodePath?: string;
  platform?: NodeJS.Platform;
  canonicalCheckout?: string | null;
  rehearsal?: boolean;
}

export function deployCheck(ctx: CommandContext, dependencies: DeployCheckDependencies = {}): WorkflowResult {
  if (dependencies.rehearsal ?? isRehearsalMode()) {
    return block(
      'workflow deploy refuses a rehearsal installation',
      'Deploy from the canonical checkout on the production server; rehearsals are started with the rehearsal command.',
    );
  }
  const root = repoRoot(ctx.cwd);
  const contextResult = checkCanonicalDeployContext(
    root,
    currentBranch(root),
    dependencies.canonicalCheckout === undefined ? resolveCanonicalCheckout() : dependencies.canonicalCheckout,
  );
  if (contextResult.severity !== 'pass') return contextResult;

  let revision: string;
  try {
    revision = runGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const changes = runGit(root, ['status', '--porcelain=v1', '--untracked-files=all']);
    if (changes) {
      return block(
        'deployment checkout has uncommitted or untracked files',
        'Commit the intended code, then deploy that commit from the clean canonical main checkout.',
        { revision, changes },
      );
    }
  } catch (err) {
    return block('deployment source revision could not be verified', 'Restore a readable Git checkout before deploy.', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    const preflight = (dependencies.inspectSupervisorLifecycleImpl ?? inspectSupervisorLifecycle)(
      root,
      dependencies.nodePath ?? process.execPath,
    );
    const platform = dependencies.platform ?? process.platform;
    if (
      platform === 'linux' &&
      preflight.startDecision !== 'systemd-user' &&
      preflight.startDecision !== 'systemd-system'
    ) {
      return block(
        'Linux production deploy requires a systemd unit supervising this checkout',
        'Install the NanoClaw systemd unit through setup (service step), then deploy again.',
        { startDecision: preflight.startDecision, platform },
      );
    }
    return pass('supervisor lifecycle preflight passed', {
      revision,
      startDecision: preflight.startDecision,
      autostartDisabledMarker: preflight.autostartDisabledMarker,
    });
  } catch (err) {
    return block(
      'supervisor lifecycle preflight failed',
      'Resolve the supervisor ownership or autostart-policy error before deploy.',
      { error: err instanceof Error ? err.message : String(err) },
    );
  }
}

export function integrateStart(
  ctx: CommandContext,
  args: { source: string; target: string; mergeBase: string; commits: SourceCommit[] },
): WorkflowResult {
  const root = stateRoot(ctx);
  const state = loadIntegrationsState(root);
  const existing = state.integrations.find(
    (item) => item.source === args.source && item.target === args.target && item.status === 'open',
  );
  if (existing) {
    return warn(`Integration already open for ${args.source}`, 'Run integrate-finish or update the existing record.');
  }

  state.integrations.push({
    source: args.source,
    target: args.target,
    startedAt: isoNow(),
    mergeBase: args.mergeBase,
    status: 'open',
    commits: args.commits.map((commit) => ({
      sourceSha: commit.sha,
      subject: commit.subject,
      patchStatus: 'pending',
      reason: null,
    })),
  });
  saveIntegrationsState(root, state);
  return pass(`Started integration ${args.source} -> ${args.target}`);
}

export function integrateDone(ctx: CommandContext, args: { source: string; target: string | null }): WorkflowResult {
  const root = stateRoot(ctx);
  const state = loadIntegrationsState(root);
  const open = state.integrations.filter(
    (item) =>
      item.source === args.source && item.status === 'open' && (args.target === null || item.target === args.target),
  );
  if (open.length === 0) {
    return block(
      `No open integration for ${args.source}${args.target ? ` -> ${args.target}` : ''}`,
      'Check pnpm workflow status for the open integration source/target.',
    );
  }
  if (open.length > 1) {
    return block(
      `Multiple open integrations for ${args.source}`,
      'Disambiguate with pnpm workflow integrate-done <source> --target <target>.',
      { targets: open.map((item) => item.target) },
    );
  }

  const record = open[0];
  const unmerged = record.commits.filter((commit) => !isAncestor(root, commit.sourceSha, record.target));
  if (unmerged.length > 0) {
    return block(
      `Integration ${record.source} -> ${record.target} is not fully merged (${unmerged.length}/${record.commits.length} commit(s) missing from ${record.target})`,
      `Land the remaining commits into ${record.target} before integrate-done, or correct the record during explicit recovery.`,
      { unmerged: unmerged.slice(0, 10).map((commit) => `${commit.sourceSha} ${commit.subject}`) },
    );
  }

  record.status = 'closed';
  saveIntegrationsState(root, state);
  return pass(`Closed integration ${record.source} -> ${record.target}`, {
    source: record.source,
    target: record.target,
  });
}

function findOpenTopicBySlug(topics: TopicRecord[], slug: string): TopicRecord | undefined {
  return topics.filter((topic) => topic.slug === slug && topic.status !== 'closed').at(-1);
}

function findTopicBySlugForClose(topics: TopicRecord[], slug: string): TopicRecord | undefined {
  const matches = topics.filter((topic) => topic.slug === slug);
  return findOpenTopicBySlug(matches, slug) ?? matches.at(-1);
}

export function openWorktree(ctx: CommandContext, slug: string): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const state = loadTopicsState(root);
  const topic = findOpenTopicBySlug(state.topics, slug);
  if (!topic) {
    return {
      ok: false,
      severity: 'block',
      reason: `No active topic registered for ${slug}`,
      nextAction: 'Run pnpm workflow claim before opening a worktree.',
    };
  }
  if (topic.worktree) {
    return warn(`Topic already has worktree ${topic.worktree}`, 'Use the existing worktree or close it first.');
  }

  const worktree = `.worktrees/${slug}`;
  execFileSync('git', ['worktree', 'add', '-b', topic.branch, worktree], { cwd: root, stdio: 'inherit' });
  topic.worktree = worktree;
  topic.status = 'active';
  saveTopicsState(root, state);
  return pass(`Opened worktree ${worktree}`, { topic });
}

export function closeWorktree(ctx: CommandContext, slug: string): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  if (hasUnreportedExecutions(root, slug))
    return block('Linked development execution needs a report before worktree closure.');
  const state = loadTopicsState(root);
  const topic = findOpenTopicBySlug(state.topics, slug);
  if (!topic?.worktree) {
    return {
      ok: false,
      severity: 'block',
      reason: `No open worktree registered for ${slug}`,
      nextAction: 'Check pnpm workflow status.',
    };
  }
  execFileSync('git', ['worktree', 'remove', topic.worktree], { cwd: root, stdio: 'inherit' });
  topic.status = 'closed';
  topic.worktree = null;
  saveTopicsState(root, state);
  return pass(`Closed worktree for ${slug}`);
}

export function claimTopic(
  ctx: CommandContext,
  args: { slug: string; plan: string | null; branch: string; scope: string[] },
): WorkflowResult {
  const root = stateRoot(ctx);
  const state = loadTopicsState(root);
  const existing = findOpenTopicBySlug(state.topics, args.slug);
  if (existing) {
    return {
      ok: false,
      severity: 'block',
      reason: `Topic is already active: ${args.slug}`,
      nextAction: `Use the existing branch ${existing.branch} or close the topic first.`,
    };
  }

  const topic: TopicRecord = {
    slug: args.slug,
    status: 'claimed',
    branch: args.branch,
    worktree: null,
    plan: args.plan,
    scope: args.scope,
    startedAt: isoNow(),
    closePlan: null,
  };
  state.topics.push(topic);
  saveTopicsState(root, state);
  return pass(`Claimed topic ${args.slug}`, { topic });
}

function hasUnreportedExecutions(root: string, slug: string): boolean {
  if (workStoreAvailable(root, cliMachineClient())) {
    const work = openWorkStore(root, {
      accessToken: cliAccessToken(),
      machineClient: cliMachineClient(),
      readonly: true,
    });
    try {
      const unfinished = work
        .executions({ topic: slug })
        .filter((execution) => execution.status === 'running' || !execution.report);
      return unfinished.length > 0;
    } finally {
      work.close();
    }
  }
  return false;
}
export function topicDone(ctx: CommandContext, args: { slug: string; note: string | null }): WorkflowResult {
  const root = stateRoot(ctx);
  if (hasUnreportedExecutions(root, args.slug))
    return block(
      'Linked development execution needs a report before topic closure.',
      'Submit workflow work-items report, including remaining work if blocked.',
    );
  const state = loadTopicsState(root);
  const topic = findTopicBySlugForClose(state.topics, args.slug);
  if (!topic) {
    return block(`No open topic registered for ${args.slug}`, 'Check pnpm workflow status for the active slug.');
  }
  if (topic.status === 'closed') {
    return block(`Topic already closed: ${args.slug}`, 'Did you mean a different slug?');
  }

  topic.status = 'closed';
  if (topic.closePlan === null) {
    topic.closePlan = args.note || 'explicit topic-done';
  } else if (args.note) {
    topic.closePlan = `${topic.closePlan} (${args.note})`;
  }
  saveTopicsState(root, state);

  try {
    const bump = bumpForkVersionPatch(root);
    const suffix = bump ? ` (fork version ${bump.previous} -> ${bump.next})` : '';
    return pass(`Closed topic ${args.slug}${suffix}`, { topic, versionBump: bump });
  } catch (err) {
    return warn(
      `Closed topic ${args.slug}, but the fork-version bump failed: ${err instanceof Error ? err.message : String(err)}`,
      'Restore the package.json forkVersion, then bump with the next topic-done.',
      { topic },
    );
  }
}

function safeHeadSha(root: string, branch: string): string | null {
  try {
    return runGit(root, ['rev-parse', '--short', branch]) || null;
  } catch {
    return null;
  }
}

export function sweepTopics(ctx: CommandContext, args: { auto: boolean }): WorkflowResult {
  const root = stateRoot(ctx);
  const state = loadTopicsState(root);
  const readyTopics = state.topics
    .filter((topic) => isTopicReadyToClose(root, topic))
    .map((topic) => ({
      topic,
      entry: {
        slug: topic.slug,
        branch: topic.branch,
        headSha: safeHeadSha(root, topic.branch),
      },
    }));
  const ready = readyTopics.map((item) => item.entry);

  if (!args.auto || ready.length === 0) {
    return pass(`sweep found ${ready.length} ready-to-close topic(s)`, { ready, auto: args.auto });
  }

  for (const { topic, entry } of readyTopics) {
    topic.status = 'closed';
    if (topic.closePlan === null) {
      topic.closePlan = `auto: branch merged into ${CANONICAL_BRANCH} at ${entry.headSha ?? 'unknown'}, worktree absent`;
    }
  }
  saveTopicsState(root, state);
  return pass(`sweep closed ${ready.length} topic(s)`, { ready, auto: true });
}

export function sessionStart(
  ctx: CommandContext,
  args: { tool: SessionRecord['tool']; intent: string; topic: string | null; branch: string },
): WorkflowResult {
  const root = stateRoot(ctx);
  const sessions = loadSessionsState(root);
  pruneStaleSessionLeases(sessions);
  const warnings = collectCoordinationWarnings(root, { sessionTopic: args.topic, sessions });
  const record: SessionRecord = {
    id: sessionId(args.tool),
    tool: args.tool,
    cwd: ctx.cwd,
    branch: args.branch,
    topic: args.topic,
    intent: args.intent,
    heartbeatAt: isoNow(),
  };
  sessions.sessions.push(record);
  saveSessionsState(root, sessions);
  try {
    const work = openWorkStore(root, { accessToken: cliAccessToken(), machineClient: cliMachineClient() });
    try {
      work.recordSession({ id: record.id, tool: record.tool, cwd: record.cwd, branch: record.branch });
    } finally {
      work.close();
    }
  } catch (error) {
    warnings.push(
      `session ID not recorded for work-item claims: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (warnings.length > 0) {
    return warn(
      `Started workflow session ${record.id}\nWarnings:\n${warnings.map((item) => `- ${item}`).join('\n')}`,
      undefined,
      {
        session: record,
        warnings,
      },
    );
  }
  return pass(`Started workflow session ${record.id}`, { session: record });
}

export type PersistentDeployPhase = 'stop' | 'build' | 'start';

export interface PersistentDeployCommand {
  phase: PersistentDeployPhase;
  command: string;
  args: string[];
}

export { DEPLOYMENT_BUILD_REVISION_FILE, recordDeploymentBuildRevision, skippableDeployPlan } from './running-build.js';

export type PersistentDeployRunResult =
  { ok: true; skipped?: DeploymentPlan } | { ok: false; phase: PersistentDeployPhase; error: string };

type PersistentDeployCommandExecutor = (step: PersistentDeployCommand, root: string) => void;
type PersistentDeployBuildExecutor = (step: PersistentDeployCommand, root: string) => void;

export function persistentDeployCommands(): PersistentDeployCommand[] {
  return [
    { phase: 'stop', command: 'bash', args: ['stop.sh'] },
    { phase: 'build', command: 'build', args: [] },
    { phase: 'start', command: 'bash', args: ['start.sh'] },
  ];
}

export function runtimeRestartCommands(): Array<{ command: string; args: string[] }> {
  return persistentDeployCommands()
    .filter((step) => step.phase !== 'build')
    .map(({ command, args }) => ({ command, args }));
}

export function runPersistentDeploy(
  root: string,
  execute: PersistentDeployCommandExecutor = (step, cwd) => {
    execFileSync(step.command, step.args, { cwd, stdio: 'inherit' });
  },
  executeBuild: PersistentDeployBuildExecutor = (_step, cwd) => {
    runHostMaintenanceOperation(cwd, { kind: 'build' });
    recordDeploymentBuildRevision(cwd);
  },
  options: { force?: boolean } = {},
): PersistentDeployRunResult {
  const skipped = options.force ? null : skippableDeployPlan(root);
  if (skipped) {
    process.stderr.write(
      `No runtime changes since the running build ${skipped.source.sinceSha}; stop, build and start skipped.\n`,
    );
    return { ok: true, skipped };
  }
  for (const step of persistentDeployCommands()) {
    try {
      if (step.phase === 'build') executeBuild(step, root);
      else execute(step, root);
    } catch (err) {
      return {
        ok: false,
        phase: step.phase,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return { ok: true };
}

export function persistentDeployFailureResult(
  failure: Exclude<PersistentDeployRunResult, { ok: true }>,
): WorkflowResult {
  const details = { phase: failure.phase, error: failure.error };
  if (failure.phase === 'stop') {
    return block(
      'deploy stopped before build because bash stop.sh failed',
      'Resolve the host/container stop and verification failure, then rerun pnpm workflow deploy. The existing dist was not replaced.',
      details,
    );
  }
  if (failure.phase === 'build') {
    return block(
      'deploy stopped the runtime but the build failed; bash start.sh was not run',
      'Fix the build failure, then rerun pnpm workflow deploy.',
      details,
    );
  }
  return block(
    'deploy built dist but bash start.sh did not reach readiness',
    'Read bash start.sh output and the runtime logs, fix startup, then rerun pnpm workflow deploy.',
    details,
  );
}

export function completePersistentDeployAfterPreflight(
  root: string,
  before: WorkflowResult,
  checkAfter: () => WorkflowResult,
  execute?: PersistentDeployCommandExecutor,
  executeBuild?: PersistentDeployBuildExecutor,
  options: { force?: boolean } = {},
): WorkflowResult {
  const execution = execute
    ? runPersistentDeploy(root, execute, executeBuild ?? execute, options)
    : runPersistentDeploy(root, undefined, undefined, options);
  if (!execution.ok) return persistentDeployFailureResult(execution);
  const after = checkAfter();
  if (after.severity !== 'pass') return after;
  if (execution.skipped) {
    return pass('persistent deploy skipped: no runtime changes since the running build', {
      before,
      after,
      plan: execution.skipped,
    });
  }
  return pass('persistent deploy completed', { before, after });
}

export function deploy(ctx: CommandContext, options: { force?: boolean } = {}): WorkflowResult {
  const before = deployCheck(ctx);
  if (before.severity !== 'pass') return before;
  const root = repoRoot(ctx.cwd);
  return completePersistentDeployAfterPreflight(root, before, () => deployCheck(ctx), undefined, undefined, options);
}

export type Stage4eRollbackExecutor = (
  root: string,
  codeCommand: RollbackCommandVector,
  buildCommand: RollbackCommandVector,
) => void;

export function rollbackStage4e(
  ctx: CommandContext,
  args: { codeCommand: RollbackCommandVector; buildCommand: RollbackCommandVector },
  execute: Stage4eRollbackExecutor = (root) => runHostMaintenanceOperation(root, { kind: 'rollback' }),
): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const branch = currentBranch(root);
  const canonical = resolveCanonicalCheckout();
  if (root !== canonical) {
    return block(
      'Stage 4e rollback must run from the canonical checkout',
      canonical ? `Run it from ${canonical}.` : 'Declare codeRoot in the installation storage-roots.json first.',
      { expected: canonical, actual: root },
    );
  }
  if (branch !== CANONICAL_BRANCH) {
    return block('Stage 4e rollback must begin on main', 'Switch to main before starting the rollback transaction.', {
      expected: CANONICAL_BRANCH,
      actual: branch,
    });
  }
  try {
    assertStage4eRollbackCommandShapes(args.codeCommand, args.buildCommand);
    execute(root, args.codeCommand, args.buildCommand);
  } catch (error) {
    return block(
      'Stage 4e rollback transaction failed; runtime state is not inferred',
      'Inspect the reported phase, verify the runtime state, and recover the parked service definition or source tree explicitly before retrying.',
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  return pass('Stage 4e rollback code and build commands completed; NanoClaw remains stopped', {
    codeCommand: args.codeCommand,
    buildCommand: args.buildCommand,
  });
}

export function smoke(_ctx: CommandContext, profile: string): WorkflowResult {
  if (!profile) {
    return {
      ok: false,
      severity: 'block',
      reason: 'smoke profile is required',
      nextAction: 'Run pnpm workflow smoke --profile <topic-slug>.',
    };
  }
  return block(
    `foreground smoke mode is not implemented: no runtime was started for profile ${profile}`,
    'Verify branch runtime behaviour by another means and do not record this command as a runtime acceptance test.',
    { profile, implemented: false },
  );
}

function changedFiles(root: string): string[] {
  const output = execFileSync('git', ['diff', '--cached', '--name-only', '-z'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output.split('\0').filter(Boolean);
}

export function preCommitTopics(root: string): TopicRecord[] {
  const topics = loadTopicsState(root).topics;
  if (!workStoreAvailable(root, cliMachineClient())) return topics;
  const store = openWorkStore(root, {
    accessToken: cliAccessToken(),
    machineClient: cliMachineClient(),
    readonly: true,
  });
  try {
    const branch = currentBranch(root);
    const checkout = fs.realpathSync(root);
    for (const execution of store.executions({ status: 'running', role: 'implementation' })) {
      if (!fs.existsSync(execution.worktree) || fs.realpathSync(execution.worktree) !== checkout) continue;
      if (store.issuedSession(execution.session)?.branch !== branch) continue;
      const { item } = store.get(execution.itemId);
      if (!item.design || item.status === 'done' || item.status === 'withdrawn') continue;
      topics.push({
        slug: item.design.topic,
        status: 'claimed',
        branch,
        worktree: execution.worktree,
        plan: item.design.plan,
        scope: item.design.scope,
        startedAt: execution.startedAt,
        closePlan: null,
      });
    }
    return topics;
  } finally {
    store.close();
  }
}

export function gitPreCommit(ctx: CommandContext): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const files = changedFiles(root);
  const topicResult = checkPreCommitTopic({
    branch: currentBranch(root),
    topics: preCommitTopics(root),
    changedFiles: files,
  });
  if (topicResult.severity !== 'pass') return topicResult;

  return archCheck(
    { cwd: root },
    {
      against: 'HEAD',
      sourceView: 'index',
      changedFiles: files,
      rejectUnstagedCheckerChanges: true,
    },
  );
}

export function gitPrePush(ctx: CommandContext): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const openTopics = loadTopicsState(root).topics.filter((topic) => topic.status !== 'closed');

  const warnings = openTopics.map((topic) => {
    if (isTopicReadyToClose(root, topic)) return `open topic ready for closure review: ${topic.slug}`;
    if (!topic.closePlan) return `open topic has no close plan: ${topic.slug}`;
    return `open topic awaiting acceptance: ${topic.slug}`;
  });
  return pass(
    warnings.length
      ? `Push allowed; open topics still require acceptance.\nWarnings:\n${warnings.map((warning) => `- ${warning}`).join('\n')}`
      : 'pre-push workflow check passed',
    { warnings },
  );
}

export function gitIntegrationHook(ctx: CommandContext, name: string): WorkflowResult {
  const root = repoRoot(ctx.cwd);
  const openIntegrations = loadIntegrationsState(root).integrations.filter((item) => item.status === 'open');
  if (name.startsWith('git-pre-') && openIntegrations.length === 0) {
    return warn(
      'no open integration record found',
      'Run pnpm workflow integrate-start before long-lived branch integration.',
    );
  }
  return pass(`${name} workflow check passed`);
}
