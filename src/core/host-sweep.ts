import { TURN_CRASH_MAX_TRIES } from '../shared/contracts/shared/runtime-event-kinds.js';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { getActiveSessions, getSession } from '../shared/db/sessions.js';
import { getAgentGroup, getAllAgentGroups, setAgentGroupArchived } from '../shared/db/agent-groups.js';
import { getDb as getCentralDb } from '../shared/db/connection.js';
import { recordAuditEvent } from '../shared/db/audit-events.js';
import { getLastUsageTurnAt } from '../shared/db/usage-turns.js';
import type { SweepExtensions } from '../shared/contracts/sweep-extension.js';
import type { SweepSessionContext } from '../shared/contracts/sweep-extension.js';
import { notifyCronTaskFailure, type CronTaskFailureNotice } from './scheduling/failure-notify.js';
import { rearmRecurringTasks } from './scheduling/recurrence.js';
import { runSweepPhases, type SweepPhaseRunnerDeps } from './extension-runtime/hooks/sweep.js';
import { newId } from '../shared/contracts/shared/ids.js';
import { type SweepMaintenanceRunnerDeps } from './extension-runtime/hooks/sweep-jobs.js';
import {
  countDueMessages,
  deleteCrashedAcks,
  deleteOrphanProcessingClaims,
  getContainerState,
  getBlockedChatByTaskSnapshot,
  getDuePendingChats,
  getCrashedAckIds,
  getMessageForRetry,
  getMessageReplayPolicy,
  getProcessingClaims,
  markMessageFailed,
  markMessagePaused,
  retryWithBackoff,
  syncProcessingAcks,
  type ContainerState,
} from '../shared/db/session-db.js';
import type { SweepJob } from '../shared/contracts/host-service.js';
import { log } from '../shared/log.js';
import { isCapabilityAvailable } from '../shared/capabilities.js';
import { GROUPS_DIR } from '../shared/config.js';
import { rotateSkillUsageLog } from '../shared/skill-usage-rotation.js';
import { isRehearsalMode } from '../shared/runtime/rehearsal-mode.js';
import {
  heartbeatPath,
  inboundDbPath,
  outboundDbPath,
  openInboundDb,
  openOutboundDb,
  openOutboundDbRw,
  readPendingMessageIds,
  resolveBackendSession,
  runtimeEventsPendingDir,
  sessionDir,
  writeSessionMessage,
} from './session/session-manager.js';
import { isSpawnPaused } from '../shared/db/spawn-pause.js';
import { reconcileSpawnPauseMarker } from './container/spawn-pause-markers.js';
import {
  detectHostUnobservedInterval,
  observableAgeMs,
  eventLoopStallDetail,
  slowSweepDetail,
  SweepActivity,
  watchEventLoop,
  type HostUnobservedInterval,
  type SweepStep,
} from './host-sweep-time.js';
import { installLeftoverAckCounter } from './container/leftover-acks.js';
import { sweepAttachments } from './inbound/attachment-sweep.js';
import {
  getActiveContainerIncarnation,
  getActiveContainerStartedAt,
  isContainerRunning,
  isTrustedTimeoutTool,
  killContainer,
} from './container/container-runner.js';
import { requestWake } from './container/request-wake.js';
import {
  getRuntimeEvents,
  harvestRuntimeEventsPendingDir,
  pruneRuntimeEvents,
  RUNTIME_EVENTS_RETENTION_DAYS,
  recordRuntimeEvent,
} from '../shared/db/runtime-events.js';
import { invalidateSnapshotCache } from './runtime-board/snapshot-cache.js';
import { maybeSampleRuntimeNow } from '../shared/runtime-board/now-sampler.js';
import { isLegitimateDbMissing } from '../shared/util/legitimate-missing.js';
import { readHeartbeatSnapshot, type HeartbeatSnapshot } from './session/session-heartbeat.js';
import { archiveRunConversations } from './runtime-board/transient-run-conversations.js';
import { applyTransientRunSessionPlan, planTransientRunSessions } from './session/transient-run-sessions.js';
import type { AgentGroup, Session } from '../shared/types.js';
import { DEFAULT_CAP_MS, nextDelayMs } from '../shared/util/backoff.js';

export function parseSqliteUtc(s: string): number {
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + 'Z');
}

const SWEEP_INTERVAL_MS = 60_000;
installLeftoverAckCounter(syncCrashedAcks);

let sweepExtensions: SweepExtensions = Object.freeze({
  beforeWake: Object.freeze([]),
  afterWake: Object.freeze([]),
});

export function installSweepExtensions(extensions: SweepExtensions): void {
  sweepExtensions = extensions;
}

let sweepJobs: readonly SweepJob[] = Object.freeze([]);
const runningSweepJobs = new Set<string>();

export function installSweepJobs(jobs: readonly SweepJob[]): void {
  sweepJobs = Object.freeze([...jobs]);
}

function runSweepJobs(now: Date, steps: SweepStep[]): void {
  for (const job of sweepJobs) {
    if (runningSweepJobs.has(job.name)) continue;
    try {
      const startedAtMs = Date.now();
      let work: ReturnType<SweepJob['run']>;
      sweepActivity.begin(job.name);
      try {
        work = job.run({ now, rehearsal: isRehearsalMode() });
      } finally {
        steps.push({ step: `job:${job.name}`, ms: Date.now() - startedAtMs });
        sweepActivity.end(job.name);
      }
      if (work) {
        runningSweepJobs.add(job.name);
        sweepActivity.begin(job.name);
        const tracked = trackSweepWork(
          Promise.resolve(work).finally(() => {
            runningSweepJobs.delete(job.name);
            sweepActivity.end(job.name);
          }),
        );
        if (job.watchdogMs)
          void runWithWatchdog(() => tracked, job.watchdogMs, job.failureLabel).catch((err) =>
            log.error(job.failureLabel, { err }),
          );
        else void tracked.catch((err) => log.error(job.failureLabel, { err }));
      }
    } catch (err) {
      log.error(job.failureLabel, { err });
    }
  }
}

function notifySweepCronFailure(
  session: Session,
  inDb: Database.Database,
  notice: CronTaskFailureNotice,
  pathLabel: string,
): void {
  try {
    notifyCronTaskFailure(inDb, session, notice);
  } catch (err) {
    log.warn(`cron-failure-notify failed (${pathLabel})`, { sessionId: session.id, messageId: notice.messageId, err });
  }
}

const sweepMaintenanceDeps: SweepMaintenanceRunnerDeps = {
  defer: (label, work) => deferSweepWork(label, work),
  withWatchdog: (body, timeoutMs, label) => runWithWatchdog(body, timeoutMs, label),
};
export const _testOnly_sweepMaintenanceDeps = sweepMaintenanceDeps;

const sweepPhaseRunnerDeps: SweepPhaseRunnerDeps = {
  trackWork: (work) => trackSweepWork(work),
  warn: (message, fields) => log.warn(message, fields),
};

const HOST_UNOBSERVED_RETENTION_MS = 24 * 60 * 60 * 1000;
export const ABSOLUTE_CEILING_MS = 30 * 60 * 1000;
export const CLAIM_STUCK_MS = 60 * 1000;

const MAX_TRIES = TURN_CRASH_MAX_TRIES;
const BACKOFF_BASE_MS = 5000;
const BACKOFF_CAP_MS = DEFAULT_CAP_MS;

const UPSTREAM_MAX_TRIES = 7;
const UPSTREAM_BACKOFF_BASE_MS = 10 * 60 * 1000;

const rehearsalTasksPaused = new Set<string>();

const ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastAttachmentSweepAt = 0;

const RUNTIME_EVENTS_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let lastRuntimeEventsPruneAt = 0;

export function maybeSweepAttachments(opts: { now: number; sweepImpl?: typeof sweepAttachments }): void {
  const impl = opts.sweepImpl ?? sweepAttachments;
  if (opts.now - lastAttachmentSweepAt < ATTACHMENT_SWEEP_INTERVAL_MS) return;

  const pendingCache = new Map<string, Set<string>>();
  const nowIso = new Date(opts.now).toISOString();
  const isPending = (agentGroupId: string, sessionId: string, messageId: string): boolean => {
    const cacheKey = `${agentGroupId}/${sessionId}`;
    let pending = pendingCache.get(cacheKey);
    if (!pending) {
      try {
        pending = readPendingMessageIds(agentGroupId, sessionId, nowIso);
      } catch (err) {
        log.warn('attachment sweep: pending lookup failed', { agentGroupId, sessionId, err });
        pending = new Set();
      }
      pendingCache.set(cacheKey, pending);
    }
    return pending.has(messageId);
  };

  try {
    const result = impl({ baseDir: 'data/v2-sessions', isPending, nowMs: opts.now });
    for (const d of result.deletedFolders) {
      recordRuntimeEvent({
        severity: 'info',
        summary: `Attachment GC: ${d.reason} (${d.bytes} bytes)`,
        agentGroupId: d.agentGroupId,
        sessionId: d.sessionId,
        detail: {
          kind: 'attachment.gc',
          sessionId: d.sessionId,
          messageId: d.messageId,
          bytes: d.bytes,
          reason: d.reason,
        },
      });
    }
    lastAttachmentSweepAt = opts.now;
  } catch (err) {
    log.warn('attachment sweep failed', { err });
  }
}

export function _testOnly_resetAttachmentSweepTimer(): void {
  lastAttachmentSweepAt = 0;
}

export function maybeRuntimeEventsPrune(opts: { now: number; pruneImpl?: typeof pruneRuntimeEvents }): void {
  const impl = opts.pruneImpl ?? pruneRuntimeEvents;
  if (opts.now - lastRuntimeEventsPruneAt < RUNTIME_EVENTS_PRUNE_INTERVAL_MS) return;

  try {
    const cutoff = new Date(opts.now - RUNTIME_EVENTS_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const deleted = impl(cutoff);
    if (deleted > 0) {
      log.info('Pruned old runtime_events rows', { deleted, retentionDays: RUNTIME_EVENTS_RETENTION_DAYS });
    }
    lastRuntimeEventsPruneAt = opts.now;
  } catch (err) {
    log.warn('runtime_events prune failed', { err });
  }
}

export function _testOnly_resetRuntimeEventsPruneTimer(): void {
  lastRuntimeEventsPruneAt = 0;
}

const GROUP_AUTO_ARCHIVE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const GROUP_AUTO_ARCHIVE_IDLE_DAYS = 30;
let lastGroupAutoArchiveAt = 0;

export function maybeAutoArchiveIdleGroups(opts: {
  now: number;
  listGroupsImpl?: typeof getAllAgentGroups;
  lastUsageImpl?: typeof getLastUsageTurnAt;
  setArchivedImpl?: typeof setAgentGroupArchived;
  recordAuditImpl?: typeof recordAuditEvent;
}): void {
  if (opts.now - lastGroupAutoArchiveAt < GROUP_AUTO_ARCHIVE_INTERVAL_MS) return;

  const listGroups = opts.listGroupsImpl ?? getAllAgentGroups;
  const lastUsage = opts.lastUsageImpl ?? getLastUsageTurnAt;
  const setArchived = opts.setArchivedImpl ?? setAgentGroupArchived;
  const recordAudit = opts.recordAuditImpl ?? recordAuditEvent;

  try {
    const cutoffMs = opts.now - GROUP_AUTO_ARCHIVE_IDLE_DAYS * 24 * 60 * 60 * 1000;
    let archivedCount = 0;

    for (const group of listGroups()) {
      if (group.archived_at != null) continue;

      const lastUsageAt = lastUsage(group.id);
      let idleSinceMs: number;
      if (lastUsageAt != null) {
        const parsed = Date.parse(lastUsageAt);
        if (Number.isNaN(parsed)) {
          log.warn('Auto-archive sweep: skipping group with unparseable usage_turns timestamp', {
            agentGroupId: group.id,
            lastUsageAt,
          });
          continue;
        }
        idleSinceMs = parsed;
      } else {
        const createdParsed = Date.parse(group.created_at ?? '');
        if (Number.isNaN(createdParsed)) {
          log.warn('Auto-archive sweep: skipping group with unparseable created_at (ledger blind spot)', {
            agentGroupId: group.id,
            createdAt: group.created_at,
          });
          continue;
        }
        idleSinceMs = createdParsed;
      }

      if (idleSinceMs >= cutoffMs) continue;

      const nowIso = new Date(opts.now).toISOString();
      setArchived(group.id, nowIso);
      recordAudit({
        actorKind: 'host',
        actorId: 'host-sweep-auto-archive',
        action: 'agent_group.auto_archive',
        status: 'succeeded',
        targetKind: 'agent_group',
        targetId: group.id,
        agentGroupId: group.id,
        summary: `Auto-archived "${group.name}" — no real turn in ${GROUP_AUTO_ARCHIVE_IDLE_DAYS}+ days.`,
        metadata: { reason: 'auto-idle', lastUsageAt, createdAt: group.created_at },
        timestamp: nowIso,
      });
      archivedCount++;
    }

    if (archivedCount > 0) {
      log.info('Auto-archive sweep archived idle groups', { archivedCount });
    }
    lastGroupAutoArchiveAt = opts.now;
  } catch (err) {
    log.warn('Group auto-archive sweep failed', { err });
  }
}

export function _testOnly_resetGroupAutoArchiveTimer(): void {
  lastGroupAutoArchiveAt = 0;
}

const TRANSIENT_RUN_LIFECYCLE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TRANSIENT_RUN_MAX_DELETES_PER_TICK = 100;
let lastTransientRunLifecycleAt = 0;

export function maybeReclaimTransientRunSessions(opts: {
  now: number;
  planImpl?: typeof planTransientRunSessions;
  applyImpl?: typeof applyTransientRunSessionPlan;
  recordAuditImpl?: typeof recordAuditEvent;
}): void {
  if (opts.now - lastTransientRunLifecycleAt < TRANSIENT_RUN_LIFECYCLE_INTERVAL_MS) return;
  const plan = opts.planImpl ?? planTransientRunSessions;
  const apply = opts.applyImpl ?? applyTransientRunSessionPlan;
  const recordAudit = opts.recordAuditImpl ?? recordAuditEvent;

  try {
    const lifecycleOpts = { now: new Date(opts.now), isContainerRunning };
    const result = apply(plan(lifecycleOpts), {
      ...lifecycleOpts,
      maxDeletes: TRANSIENT_RUN_MAX_DELETES_PER_TICK,
      archiveBeforeDelete: archiveRunConversations,
    });
    if (result.closed.length || result.deleted.length || result.refused.length) {
      const { closed, deleted, archiveFailed, bytesFreed, deferred } = result;
      const counts = { closed: closed.length, deleted: deleted.length, archiveFailed: archiveFailed.length };
      recordAudit({
        actorKind: 'host',
        actorId: 'host-sweep-transient-run-sessions',
        action: 'session.transient_run_reclaim',
        status: result.refused.length ? 'partial' : 'succeeded',
        targetKind: 'session',
        summary: `Closed ${result.closed.length}, deleted ${result.deleted.length} transient run session(s), freed ${result.bytesFreed} bytes.`,
        metadata: { ...counts, bytesFreed, deferred, refused: result.refused.slice(0, 20) },
        timestamp: new Date(opts.now).toISOString(),
      });
      log.info('Transient run session reclaim', { ...counts, bytesFreed, deferred, refused: result.refused.length });
    }
    if (result.deferred === 0) lastTransientRunLifecycleAt = opts.now;
  } catch (err) {
    log.warn('Transient run session reclaim failed', { err });
  }
}

export function _testOnly_resetTransientRunLifecycleTimer(): void {
  lastTransientRunLifecycleAt = 0;
}

export function _testOnly_beginSweepLifecycleTracking(): void {
  trackingSweepLifecycle = true;
}

export function _testOnly_isHostSweepRunning(): boolean {
  return running;
}

export async function runWithWatchdog(body: () => Promise<void>, timeoutMs: number, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bodyWork = trackSweepWork(body());
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} watchdog fired after ${timeoutMs}ms (likely a half-open socket)`));
    }, timeoutMs);
    if (typeof timer === 'object' && timer && 'unref' in timer) {
      (timer as { unref: () => void }).unref();
    }
  });
  try {
    await Promise.race([bodyWork, watchdog]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type StuckDecision =
  | { action: 'ok' }
  | {
      action: 'kill-ceiling';
      heartbeatAgeMs: number;
      ceilingMs: number;
      wallClockAgeMs?: number;
      unobservedMs?: number;
    }
  | {
      action: 'kill-claim';
      messageId: string;
      claimAgeMs: number;
      toleranceMs: number;
      wallClockAgeMs?: number;
      unobservedMs?: number;
    }
  | {
      action: 'kill-idle';
      ageMs: number;
      ceilingMs: number;
      wallClockAgeMs?: number;
      unobservedMs?: number;
    };

export function decideStuckAction(args: {
  now: number;
  currentIncarnationId: string | null;
  heartbeat: HeartbeatSnapshot;
  containerState: ContainerState | null;
  claims: Array<{ message_id: string; status_changed: string; incarnation_id: string | null }>;
  containerStartedAtMs?: number | null;
  unobservedIntervals?: readonly HostUnobservedInterval[];
}): StuckDecision {
  const { now, currentIncarnationId, heartbeat, containerState, claims } = args;
  const containerStartedAtMs = args.containerStartedAtMs ?? null;
  const unobservedIntervals = args.unobservedIntervals ?? [];
  const declaredOperationMs = declaredOperationTimeoutMs(containerState);

  if (heartbeat.validForCurrentIncarnation) {
    const heartbeatAge = observableAgeMs(now, heartbeat.lastSeenAtMs, unobservedIntervals);
    const ceiling = Math.max(ABSOLUTE_CEILING_MS, declaredOperationMs ?? 0);
    if (heartbeatAge.ageMs > ceiling) {
      return {
        action: 'kill-ceiling',
        heartbeatAgeMs: heartbeatAge.ageMs,
        ceilingMs: ceiling,
        ...(heartbeatAge.unobservedMs > 0
          ? { wallClockAgeMs: heartbeatAge.wallClockAgeMs, unobservedMs: heartbeatAge.unobservedMs }
          : {}),
      };
    }
  }

  const tolerance = Math.max(CLAIM_STUCK_MS, declaredOperationMs ?? 0);
  let hasRecentClaim = false;
  for (const claim of claims) {
    if (
      currentIncarnationId !== null &&
      claim.incarnation_id !== null &&
      claim.incarnation_id !== currentIncarnationId
    ) {
      continue;
    }
    const claimedAt = parseSqliteUtc(claim.status_changed);
    if (Number.isNaN(claimedAt)) continue;
    const claimAge = observableAgeMs(now, claimedAt, unobservedIntervals);
    if (claimAge.ageMs <= tolerance) {
      hasRecentClaim = true;
      continue;
    }
    if (heartbeat.validForCurrentIncarnation && heartbeat.lastSeenAtMs > claimedAt) continue;
    return {
      action: 'kill-claim',
      messageId: claim.message_id,
      claimAgeMs: claimAge.ageMs,
      toleranceMs: tolerance,
      ...(claimAge.unobservedMs > 0
        ? { wallClockAgeMs: claimAge.wallClockAgeMs, unobservedMs: claimAge.unobservedMs }
        : {}),
    };
  }

  if (containerStartedAtMs !== null && !heartbeat.validForCurrentIncarnation && !hasRecentClaim) {
    const processAge = observableAgeMs(now, containerStartedAtMs, unobservedIntervals);
    const ceiling = Math.max(ABSOLUTE_CEILING_MS, declaredOperationMs ?? 0);
    if (processAge.ageMs > ceiling) {
      return {
        action: 'kill-idle',
        ageMs: processAge.ageMs,
        ceilingMs: ceiling,
        ...(processAge.unobservedMs > 0
          ? { wallClockAgeMs: processAge.wallClockAgeMs, unobservedMs: processAge.unobservedMs }
          : {}),
      };
    }
  }

  return { action: 'ok' };
}

let running = false;
let trackingSweepLifecycle = false;
let sweepTimer: ReturnType<typeof setTimeout> | null = null;
let stopEventLoopWatch: (() => void) | null = null;
const sweepActivity = new SweepActivity();
const EVENT_LOOP_STALL_EVENT_GAP_MS = 5_000;
let chatBlockTimer: ReturnType<typeof setInterval> | null = null;
const observedChatBlocks = new Set<string>();
const chatBlockReadFailures = new Map<string, number>();
let currentSweep: Promise<void> | null = null;
let stopSweepPromise: Promise<void> | null = null;
const inFlightSweepWork = new Set<Promise<void>>();
let nextSweepScheduledAtMs: number | null = null;
let nextSweepDueAtMs: number | null = null;
let hostUnobservedIntervals: HostUnobservedInterval[] = [];

function trackSweepWork<T>(work: Promise<T>): Promise<T> {
  if (!trackingSweepLifecycle) return work;
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  inFlightSweepWork.add(settled);
  void settled.finally(() => inFlightSweepWork.delete(settled));
  return work;
}

function deferSweepWork(label: string, work: () => void | Promise<void>): void {
  const deferred = new Promise<void>((resolve) => {
    setImmediate(() => {
      void Promise.resolve()
        .then(work)
        .catch((err) => log.error(label, { err }))
        .finally(resolve);
    });
  });
  trackSweepWork(deferred);
}

async function waitForSweepWork(): Promise<void> {
  while (inFlightSweepWork.size > 0) {
    await Promise.allSettled([...inFlightSweepWork]);
  }
}

function launchSweep(): void {
  if (!running || currentSweep) return;
  const work = trackSweepWork(sweep());
  currentSweep = work;
  void work
    .catch((err) => log.error('Host sweep failed', { err }))
    .finally(() => {
      if (currentSweep === work) currentSweep = null;
    });
}

function sampleChatBlocks(): void {
  if (!running) return;
  try {
    const sessions = new Map(
      getActiveSessions()
        .filter((session) => isContainerRunning(session.id) || observedChatBlocks.has(session.id))
        .map((session) => [session.id, session]),
    );
    for (const id of observedChatBlocks) {
      if (sessions.has(id)) continue;
      const session = getSession(id);
      if (session) sessions.set(id, session);
      else observedChatBlocks.delete(id);
    }
    for (const session of sessions.values()) {
      let inbound: ReturnType<typeof openInboundDb> | null = null;
      let outbound: ReturnType<typeof openOutboundDb> | null = null;
      try {
        if (
          !fs.existsSync(inboundDbPath(session.agent_group_id, session.id)) ||
          !fs.existsSync(outboundDbPath(session.agent_group_id, session.id))
        )
          continue;
        inbound = new Database(inboundDbPath(session.agent_group_id, session.id), {
          readonly: true,
          fileMustExist: true,
        });
        outbound = new Database(outboundDbPath(session.agent_group_id, session.id), {
          readonly: true,
          fileMustExist: true,
        });
        inbound.pragma('busy_timeout = 1000');
        outbound.pragma('busy_timeout = 1000');
        observeBlockedChatByTask(inbound, outbound, session, isContainerRunning(session.id));
        const latest = getRuntimeEvents({
          sessionId: session.id,
          kinds: ['session.chat-blocked-by-task', 'session.chat-block-cleared'],
          limit: 1,
        })[0];
        if (latest?.kind === 'session.chat-blocked-by-task') observedChatBlocks.add(session.id);
        else observedChatBlocks.delete(session.id);
        chatBlockReadFailures.delete(session.id);
      } catch (error) {
        const now = Date.now();
        if (now - (chatBlockReadFailures.get(session.id) ?? 0) >= 60_000) {
          emitSessionDbUnreadable(session.agent_group_id, session.id, '聊天阻塞状态读取失败', error);
          chatBlockReadFailures.set(session.id, now);
        }
      } finally {
        inbound?.close();
        outbound?.close();
      }
    }
  } catch (error) {
    log.error('Chat blocking sampler failed', { err: error });
  }
}

export function startHostSweep(): void {
  if (running || stopSweepPromise) return;
  running = true;
  let lastStallEventMs = 0;
  stopEventLoopWatch = watchEventLoop((lagMs) => {
    const detail = eventLoopStallDetail(lagMs, sweepActivity.drain());
    if (!detail || Date.now() - lastStallEventMs < EVENT_LOOP_STALL_EVENT_GAP_MS) return;
    lastStallEventMs = Date.now();
    try {
      recordRuntimeEvent({ severity: 'info', summary: `Host event loop held for ${lagMs} ms`, detail });
    } catch (err) {
      log.warn('Host sweep: event loop stall report failed', { err });
    }
  });
  trackingSweepLifecycle = true;
  stopSweepPromise = null;
  nextSweepScheduledAtMs = null;
  nextSweepDueAtMs = null;
  hostUnobservedIntervals = [];
  observedChatBlocks.clear();
  chatBlockReadFailures.clear();
  const previousBlocks = getCentralDb()
    .prepare(
      `
    SELECT session_id FROM (
      SELECT session_id, kind, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY occurred_at DESC, id DESC) AS position
      FROM runtime_events WHERE kind IN ('session.chat-blocked-by-task','session.chat-block-cleared')
    ) WHERE position=1 AND kind='session.chat-blocked-by-task' AND session_id IS NOT NULL
  `,
    )
    .all() as Array<{ session_id: string }>;
  for (const previous of previousBlocks) observedChatBlocks.add(previous.session_id);
  chatBlockTimer = setInterval(sampleChatBlocks, 5_000);
  sampleChatBlocks();
  launchSweep();
}

export function stopHostSweep(): Promise<void> {
  running = false;
  stopEventLoopWatch?.();
  stopEventLoopWatch = null;
  if (chatBlockTimer) {
    clearInterval(chatBlockTimer);
    chatBlockTimer = null;
  }
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
  if (!stopSweepPromise) {
    const stopping: Promise<void> = waitForSweepWork().finally(() => {
      currentSweep = null;
      trackingSweepLifecycle = false;
      if (stopSweepPromise === stopping) stopSweepPromise = null;
    });
    stopSweepPromise = stopping;
  }
  return stopSweepPromise;
}

async function sweep(): Promise<void> {
  if (!running) return;

  const sweepStartedAtMs = Date.now();
  if (nextSweepScheduledAtMs !== null && nextSweepDueAtMs !== null) {
    const unobservedInterval = detectHostUnobservedInterval(nextSweepScheduledAtMs, nextSweepDueAtMs, sweepStartedAtMs);
    if (unobservedInterval) {
      hostUnobservedIntervals.push(unobservedInterval);
      const retainAfterMs = sweepStartedAtMs - HOST_UNOBSERVED_RETENTION_MS;
      hostUnobservedIntervals = hostUnobservedIntervals.filter((interval) => interval.endMs >= retainAfterMs);
      log.info('Host sweep resumed after unobserved timer gap; excluding gap from container SLAs', {
        timerLagMs: sweepStartedAtMs - nextSweepDueAtMs,
        unobservedMs: unobservedInterval.endMs - unobservedInterval.startMs,
      });
    }
  }

  const steps: SweepStep[] = [];
  const timed = (step: string, run: () => void): void => {
    const startedAtMs = Date.now();
    sweepActivity.begin(step);
    try {
      run();
    } finally {
      steps.push({ step, ms: Date.now() - startedAtMs });
      if (step !== 'runtime-now') sweepActivity.end(step);
    }
  };

  try {
    let sessions: Session[] = [];
    try {
      sessions = getActiveSessions();
    } catch (err) {
      log.error('Host sweep: getActiveSessions failed', { err });
      return;
    }

    const spawnPaused = isSpawnPaused();
    const nowIso = new Date().toISOString();

    for (const session of sessions) {
      try {
        reconcileSpawnPauseMarker(sessionDir(session.agent_group_id, session.id), spawnPaused, nowIso);
      } catch (err) {
        log.warn('Host sweep: spawn-pause marker reconcile failed', {
          sessionId: session.id,
          agentGroupId: session.agent_group_id,
          err,
        });
      }
      const sessionStartedAtMs = Date.now();
      sweepActivity.begin('session');
      try {
        await sweepSession(session, hostUnobservedIntervals);
      } catch (err) {
        log.error('sweepSession failed', {
          sessionId: session.id,
          agentGroupId: session.agent_group_id,
          err,
        });
      } finally {
        steps.push({ step: `session:${session.id}`, ms: Date.now() - sessionStartedAtMs });
        sweepActivity.end('session');
      }
    }

    try {
      timed('attachments', () => maybeSweepAttachments({ now: Date.now() }));
    } catch (err) {
      log.error('Host sweep: maybeSweepAttachments failed', { err });
    }

    try {
      timed('runtime-events-prune', () => maybeRuntimeEventsPrune({ now: Date.now() }));
    } catch (err) {
      log.error('Host sweep: maybeRuntimeEventsPrune failed', { err });
    }

    try {
      timed('auto-archive', () => maybeAutoArchiveIdleGroups({ now: Date.now() }));
    } catch (err) {
      log.error('Host sweep: maybeAutoArchiveIdleGroups failed', { err });
    }

    try {
      timed('transient-sessions', () => maybeReclaimTransientRunSessions({ now: Date.now() }));
    } catch (err) {
      log.error('Host sweep: maybeReclaimTransientRunSessions failed', { err });
    }

    try {
      timed('runtime-now', () => {
        sweepActivity.begin('runtime-now');
        void trackSweepWork(maybeSampleRuntimeNow({ now: Date.now() })).finally(() => sweepActivity.end('runtime-now'));
      });
    } catch (err) {
      log.error('Host sweep: maybeSampleRuntimeNow failed', { err });
    }

    runSweepJobs(new Date(), steps);
  } finally {
    try {
      const detail = slowSweepDetail(Date.now() - sweepStartedAtMs, steps);
      if (detail) {
        recordRuntimeEvent({ severity: 'info', summary: `Host sweep took ${detail.totalMs} ms`, detail });
      }
    } catch (err) {
      log.warn('Host sweep: slow tick report failed', { err });
    }
    if (running) {
      nextSweepScheduledAtMs = Date.now();
      nextSweepDueAtMs = nextSweepScheduledAtMs + SWEEP_INTERVAL_MS;
      sweepTimer = setTimeout(() => {
        sweepTimer = null;
        launchSweep();
      }, SWEEP_INTERVAL_MS);
    }
  }
}

function emitSessionDbUnreadable(agentGroupId: string, sessionId: string, summary: string, err: unknown): void {
  recordRuntimeEvent({
    severity: 'error',
    summary,
    agentGroupId,
    sessionId,
    detail: {
      kind: 'observability.event-write-failed',
      originalKind: 'session-db-unreadable',
      error: err instanceof Error ? err.message : String(err),
    },
  });
}

export function rotateSkillUsageForGroup(group: AgentGroup, groupsDir: string = GROUPS_DIR): void {
  if (!isCapabilityAvailable('retrospective')) return;
  const retentionDays = group.skill_usage_retention_days ?? 90;
  try {
    const dropped = rotateSkillUsageLog(path.resolve(groupsDir, group.folder), retentionDays);
    if (dropped > 0) log.info('Rotated .skill-usage.jsonl', { groupId: group.id, dropped, retentionDays });
  } catch (err) {
    log.warn('Skill usage log rotation failed', { groupId: group.id, err });
  }
}

async function sweepSession(
  session: Session,
  unobservedIntervals: readonly HostUnobservedInterval[] = [],
): Promise<void> {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  const inPath = inboundDbPath(agentGroup.id, session.id);
  if (!fs.existsSync(inPath)) return;

  let inDb: Database.Database | null = null;
  let outDb: Database.Database | null = null;
  const closeSessionDbsBeforeAwait = (): void => {
    inDb?.close();
    outDb?.close();
    inDb = null;
    outDb = null;
  };
  const reopenSessionDbsAfterWake = (): boolean => {
    try {
      inDb = openInboundDb(agentGroup.id, session.id);
    } catch (err) {
      log.error('inbound.db unreadable after wake; ending sweep for session', {
        sessionId: session.id,
        agentGroupId: agentGroup.id,
        err,
      });
      return false;
    }
    try {
      outDb = openOutboundDb(agentGroup.id, session.id);
    } catch (err) {
      outDb = null;
      if (!isLegitimateDbMissing(err)) {
        log.error('outbound.db unreadable after wake; post-wake sweep degraded', {
          sessionId: session.id,
          agentGroupId: agentGroup.id,
          err,
        });
      }
    }
    return true;
  };
  try {
    inDb = openInboundDb(agentGroup.id, session.id);
  } catch (err) {
    if (isLegitimateDbMissing(err)) return;
    log.error('inbound.db unreadable; session skipped this sweep', {
      sessionId: session.id,
      agentGroupId: agentGroup.id,
      err,
    });
    emitSessionDbUnreadable(agentGroup.id, session.id, 'inbound.db unreadable; session skipped this sweep', err);
    return;
  }

  try {
    outDb = openOutboundDb(agentGroup.id, session.id);
  } catch (err) {
    if (isLegitimateDbMissing(err)) {
    } else {
      log.error('outbound.db unreadable; sweep will degrade for this session', {
        sessionId: session.id,
        agentGroupId: agentGroup.id,
        err,
      });
      emitSessionDbUnreadable(agentGroup.id, session.id, 'outbound.db unreadable; sweep degraded', err);
    }
  }

  try {
    const alive = isContainerRunning(session.id);

    if (outDb) {
      syncProcessingAcks(inDb, outDb);
      if (!alive) syncCrashedAcks(inDb, outDb, session);
    }

    const phaseContext = (): SweepSessionContext => {
      if (!inDb) throw new Error(`sweep phase context requested without an inbound handle for ${session.id}`);
      return { session, agentGroup, inDb, outDb, sweepIntervalMs: SWEEP_INTERVAL_MS };
    };

    if (isRehearsalMode() && inDb && !rehearsalTasksPaused.has(session.id)) {
      const paused = inDb
        .prepare("UPDATE messages_in SET status = 'paused' WHERE kind = 'task' AND status = 'pending'")
        .run().changes;
      rehearsalTasksPaused.add(session.id);
      if (paused > 0) log.info('Rehearsal: paused inherited scheduled tasks', { sessionId: session.id, paused });
    }

    await runSweepPhases(sweepExtensions.beforeWake, phaseContext(), sweepPhaseRunnerDeps);

    if (!alive && outDb) {
      resetStuckProcessingRows(inDb, outDb, session, 'container not running before replacement wake');
    }

    const dueCount = countDueMessages(inDb);
    if (dueCount > 0 && !alive) {
      log.info('Waking container for due messages', { sessionId: session.id, count: dueCount });
      closeSessionDbsBeforeAwait();
      try {
        await requestWake(session, 'sweep');
      } catch (err) {
        log.warn('Sweep wake request failed; retried next tick', { sessionId: session.id, err });
      }
      if (!reopenSessionDbsAfterWake()) return;
    }

    const aliveAfterWake = isContainerRunning(session.id);

    if (!aliveAfterWake && outDb) {
      resetStuckProcessingRows(inDb, outDb, session, 'container not running');
    }

    if (aliveAfterWake && outDb) {
      enforceRunningContainerSla(inDb, outDb, session, agentGroup.id, unobservedIntervals);
    }

    if (inDb) rearmRecurringTasks(inDb, session);
    if (inDb) rotateSkillUsageForGroup(agentGroup);
    if (inDb) await runSweepPhases(sweepExtensions.afterWake, phaseContext(), sweepPhaseRunnerDeps);
  } finally {
    inDb?.close();
    outDb?.close();
  }

  await harvestPendingForSession(session, agentGroup);
}

async function harvestPendingForSession(session: Session, agentGroup: AgentGroup): Promise<void> {
  try {
    const result = harvestRuntimeEventsPendingDir(runtimeEventsPendingDir(agentGroup.id, session.id));
    if (result.harvested > 0 || result.skippedDuplicate > 0) {
      invalidateSnapshotCache();
    }
  } catch (err) {
    log.warn('host-sweep file harvest failed (continuing sweep)', {
      sessionId: session.id,
      agentGroupId: agentGroup.id,
      err,
    });
    recordRuntimeEvent({
      severity: 'warn',
      summary: 'runtime_events harvest failed in host-sweep fallback',
      agentGroupId: agentGroup.id,
      sessionId: session.id,
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'runtime-events-harvest-failed',
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

export async function _testOnly_sweepSession(session: Session): Promise<void> {
  await sweepSession(session);
}

function declaredOperationTimeoutMs(state: ContainerState | null): number | null {
  if (!state?.current_tool || !isTrustedTimeoutTool(state.current_tool)) return null;
  const timeoutMs = state.tool_declared_timeout_ms;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) return null;
  return timeoutMs;
}

// container_state is re-read every tick. A persistent read failure, commonly a
// hot rollback journal left on outbound.db by an unclean host restart (SQLite
// needs a write lock to replay it, so the read-only connection from
// openOutboundDb gets "attempt to write a readonly database" until the
// session's container writes again), would log the same error every tick.
// Remember the last error per session: the same failure is reported once, a
// different message is reported again, and a successful read clears the entry
// so a later recurrence is reported fresh.
const lastContainerStateReadError = new Map<string, string>();

export function shouldEmitContainerStateReadFailure(sessionId: string, errorMessage: string): boolean {
  if (lastContainerStateReadError.get(sessionId) === errorMessage) return false;
  lastContainerStateReadError.set(sessionId, errorMessage);
  return true;
}

export function clearContainerStateReadFailure(sessionId: string): void {
  lastContainerStateReadError.delete(sessionId);
}

export function observeBlockedChatByTask(
  inDb: Database.Database,
  outDb: Database.Database,
  session: Pick<Session, 'id' | 'agent_group_id'>,
  running: boolean,
  nowMs = Date.now(),
): void {
  const latest = getRuntimeEvents({
    sessionId: session.id,
    kinds: ['session.chat-blocked-by-task', 'session.chat-block-cleared'],
    limit: 1,
  })[0];
  const active =
    latest?.kind === 'session.chat-blocked-by-task'
      ? (JSON.parse(latest.detail_json) as Extract<
          import('../shared/contracts/shared/runtime-event-kinds.js').RuntimeEventDetail,
          { kind: 'session.chat-blocked-by-task' }
        >)
      : null;
  if (active) {
    const taskRunning =
      running && getProcessingClaims(outDb).some((claim) => claim.message_id === active.blockingTaskId);
    const replyIds = (
      outDb.prepare('SELECT id FROM messages_out WHERE in_reply_to = ?').all(active.oldestInboundId) as Array<{
        id: string;
      }>
    ).map((row) => row.id);
    const replyDelivered = replyIds.some((id) =>
      inDb.prepare("SELECT 1 FROM delivered WHERE message_out_id = ? AND status = 'delivered'").get(id),
    );
    const waitingMessages = getDuePendingChats(inDb, nowMs);
    const queueEmpty = waitingMessages.length === 0;
    if (replyDelivered || (!taskRunning && queueEmpty)) {
      const completedMessages = (active.waitingMessages ?? []).map((message) => {
        const replies = outDb.prepare('SELECT id FROM messages_out WHERE in_reply_to = ?').all(message.id) as Array<{
          id: string;
        }>;
        const times = replies
          .flatMap((reply) => {
            const delivered = inDb
              .prepare("SELECT delivered_at FROM delivered WHERE message_out_id = ? AND status = 'delivered'")
              .get(reply.id) as { delivered_at: string | null } | undefined;
            return delivered?.delivered_at ? [delivered.delivered_at] : [];
          })
          .sort();
        return { ...message, repliedAt: times[0] ?? null };
      });
      recordRuntimeEvent({
        severity: 'info',
        summary: '后台任务阻塞已停止',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        taskId: active.blockingTaskId,
        occurredAt: new Date(nowMs).toISOString(),
        detail: {
          kind: 'session.chat-block-cleared',
          blockingTaskId: active.blockingTaskId,
          oldestInboundId: active.oldestInboundId,
          reason: replyDelivered ? 'reply-delivered' : 'task-ended-queue-empty',
          waitingMessages: completedMessages,
        },
      });
    } else {
      const oldestAt =
        active.oldestInboundAt ?? new Date(Date.parse(latest!.occurred_at) - active.oldestWaitMs).toISOString();
      const oldestWaitMs = Math.max(0, nowMs - Date.parse(oldestAt));
      const previousLevel = active.blockingLevel ?? (latest!.severity === 'error' ? 'error' : 'warn');
      const upgraded = oldestWaitMs >= 600_000 && previousLevel !== 'error';
      if (upgraded || nowMs - Date.parse(latest!.occurred_at) >= 60_000) {
        recordRuntimeEvent({
          severity: upgraded ? 'error' : 'info',
          summary: upgraded ? '聊天阻塞已超过十分钟' : '聊天阻塞状态重评估',
          agentGroupId: session.agent_group_id,
          sessionId: session.id,
          taskId: active.blockingTaskId,
          occurredAt: new Date(nowMs).toISOString(),
          detail: {
            ...active,
            oldestInboundAt: oldestAt,
            oldestWaitMs,
            phase: upgraded ? 'upgrade' : 'observation',
            blockingLevel: upgraded ? 'error' : previousLevel,
            blockingTaskActive: taskRunning,
            queuedInboundCount: waitingMessages.length,
            waitingMessages,
            episodeStartedAt: active.episodeStartedAt ?? latest!.occurred_at,
          },
        });
      }
    }
    return;
  }
  if (!running) return;
  const blocked = getBlockedChatByTaskSnapshot(inDb, outDb, nowMs);
  if (!blocked) return;
  const oldestWaitMs = nowMs - Date.parse(blocked.oldestInboundAt);
  if (!Number.isFinite(oldestWaitMs) || oldestWaitMs < 120_000) return;
  const blockingLevel = oldestWaitMs >= 600_000 ? 'error' : 'warn';
  recordRuntimeEvent({
    severity: blockingLevel,
    summary: blockingLevel === 'error' ? '聊天阻塞已超过十分钟' : '聊天被后台任务阻塞',
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    taskId: blocked.taskId,
    occurredAt: new Date(nowMs).toISOString(),
    detail: {
      kind: 'session.chat-blocked-by-task',
      blockingTaskId: blocked.taskId,
      blockingTaskRaw: blocked.taskContent,
      blockingSeriesId: blocked.seriesId,
      blockingStartedAt: blocked.taskStartedAt,
      oldestInboundId: blocked.oldestInboundId,
      oldestInboundAt: blocked.oldestInboundAt,
      oldestWaitMs,
      queuedInboundCount: blocked.queuedInboundCount,
      waitingMessages: blocked.waitingMessages,
      phase: 'initial',
      blockingLevel,
      blockingTaskActive: true,
      episodeStartedAt: new Date(nowMs).toISOString(),
    },
  });
}

function enforceRunningContainerSla(
  inDb: Database.Database,
  outDb: Database.Database,
  session: Session,
  agentGroupId: string,
  unobservedIntervals: readonly HostUnobservedInterval[],
): void {
  const incarnationId = getActiveContainerIncarnation(session.id);
  const heartbeat = readHeartbeatSnapshot(heartbeatPath(agentGroupId, session.id), incarnationId);
  const containerStateRr = getContainerState(outDb);
  if (containerStateRr.err) {
    const errMessage = containerStateRr.err.message;
    if (shouldEmitContainerStateReadFailure(session.id, errMessage)) {
      log.error('container_state read failed; treating as idle for this tick', {
        sessionId: session.id,
        agentGroupId,
        err: containerStateRr.err,
      });
      emitSessionDbUnreadable(
        agentGroupId,
        session.id,
        'container_state unreadable; treating as idle',
        containerStateRr.err,
      );
    }
  } else {
    clearContainerStateReadFailure(session.id);
  }
  const decision = decideStuckAction({
    now: Date.now(),
    currentIncarnationId: incarnationId,
    heartbeat,
    containerState: containerStateRr.value,
    claims: getProcessingClaims(outDb),
    containerStartedAtMs: getActiveContainerStartedAt(session.id),
    unobservedIntervals,
  });

  if (decision.action === 'ok') return;

  if (decision.action === 'kill-idle') {
    log.warn('Killing idle container past process-age ceiling (heartbeat-blind)', {
      sessionId: session.id,
      ageMs: decision.ageMs,
      ceilingMs: decision.ceilingMs,
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'Container killed (idle-ceiling)',
      agentGroupId,
      sessionId: session.id,
      detail: {
        kind: 'container.killed',
        reason: 'idle-ceiling',
        ageMs: decision.ageMs,
        ceilingMs: decision.ceilingMs,
        incarnationId: incarnationId ?? 'unknown',
        ...(decision.wallClockAgeMs !== undefined ? { wallClockAgeMs: decision.wallClockAgeMs } : {}),
        ...(decision.unobservedMs !== undefined ? { unobservedMs: decision.unobservedMs } : {}),
      },
    });
    killContainer(session.id, 'idle-ceiling');
    resetStuckProcessingRows(inDb, outDb, session, 'idle-ceiling');
    return;
  }

  if (decision.action === 'kill-ceiling') {
    log.warn('Killing container past absolute ceiling', {
      sessionId: session.id,
      heartbeatAgeMs: decision.heartbeatAgeMs,
      ceilingMs: decision.ceilingMs,
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'Container killed (absolute-ceiling)',
      agentGroupId,
      sessionId: session.id,
      detail: {
        kind: 'container.killed',
        reason: 'absolute-ceiling',
        ageMs: decision.heartbeatAgeMs,
        ceilingMs: decision.ceilingMs,
        incarnationId: incarnationId ?? 'unknown',
        ...(decision.wallClockAgeMs !== undefined ? { wallClockAgeMs: decision.wallClockAgeMs } : {}),
        ...(decision.unobservedMs !== undefined ? { unobservedMs: decision.unobservedMs } : {}),
      },
    });
    killContainer(session.id, 'absolute-ceiling');
    resetStuckProcessingRows(inDb, outDb, session, 'absolute-ceiling');
    return;
  }

  log.warn('Killing container — message claimed then silent', {
    sessionId: session.id,
    messageId: decision.messageId,
    claimAgeMs: decision.claimAgeMs,
    toleranceMs: decision.toleranceMs,
  });
  recordRuntimeEvent({
    severity: 'error',
    summary: 'Container killed (claim-stuck)',
    agentGroupId,
    sessionId: session.id,
    detail: {
      kind: 'container.killed',
      reason: 'claim-stuck',
      ageMs: decision.claimAgeMs,
      toleranceMs: decision.toleranceMs,
      incarnationId: incarnationId ?? 'unknown',
      ...(decision.wallClockAgeMs !== undefined ? { wallClockAgeMs: decision.wallClockAgeMs } : {}),
      ...(decision.unobservedMs !== undefined ? { unobservedMs: decision.unobservedMs } : {}),
    },
  });
  killContainer(session.id, 'claim-stuck');
  resetStuckProcessingRows(inDb, outDb, session, 'claim-stuck');
}

export function syncCrashedAcks(
  inDb: Database.Database,
  outDb: Database.Database,
  session: Session,
  writableOutDb?: Database.Database,
): void {
  const now = Date.now();
  const acks = getCrashedAckIds(outDb);
  for (const { messageId, status, upstream } of acks) {
    const msg = getMessageForRetry(inDb, messageId, 'pending');
    if (!msg) continue;
    if (msg.processAfter && parseSqliteUtc(msg.processAfter) > now) continue;
    const reason = status === 'failed' ? 'turn-failed' : 'turn-crashed';

    if (parkIfFailClosed(inDb, session, msg, reason)) continue;

    const maxTries = upstream ? UPSTREAM_MAX_TRIES : MAX_TRIES;
    const backoffBaseMs = upstream ? UPSTREAM_BACKOFF_BASE_MS : BACKOFF_BASE_MS;

    if (msg.tries >= maxTries) {
      markMessageFailed(inDb, msg.id);
      log.warn('Crashed schedule task marked failed after max retries', {
        messageId: msg.id,
        sessionId: session.id,
        tries: msg.tries,
        maxTries,
        ...(upstream ? { upstreamClassification: upstream.classification } : {}),
      });
      recordRuntimeEvent({
        severity: 'error',
        summary: 'Schedule task failed (max retries after crash)',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        detail: {
          kind: 'schedule.task-failed-after-max-retries',
          messageId: msg.id,
          reason,
          tries: msg.tries,
          maxTries,
          ...(upstream ? { upstreamClassification: upstream.classification, upstreamMessage: upstream.message } : {}),
        },
      });
      notifySweepCronFailure(session, inDb, { messageId: msg.id, reason, tries: msg.tries }, 'crashed ack path');
    } else {
      const backoffMs = nextDelayMs(msg.tries + 1, { baseMs: backoffBaseMs, capMs: BACKOFF_CAP_MS });
      retryWithBackoff(inDb, msg.id, Math.floor(backoffMs / 1000));
      log.info('Backed off crashed schedule task', {
        messageId: msg.id,
        tries: msg.tries,
        backoffMs,
        reason,
        ...(upstream ? { upstreamClassification: upstream.classification } : {}),
      });
      recordRuntimeEvent({
        severity: 'info',
        summary: 'Schedule task reset with backoff (crash)',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        detail: {
          kind: 'schedule.task-reset-with-backoff',
          messageId: msg.id,
          nextAt: new Date(now + backoffMs).toISOString(),
          claimAgeMs: 0,
          ...(upstream ? { upstreamClassification: upstream.classification } : {}),
        },
      });
    }
  }

  if (acks.length > 0) {
    const ownsDb = !writableOutDb;
    let useDb: Database.Database | null = writableOutDb ?? null;
    try {
      if (!useDb) useDb = openOutboundDbRw(session.agent_group_id, session.id);
      deleteCrashedAcks(
        useDb,
        acks.map((ack) => ack.messageId),
      );
    } catch (err) {
      log.warn('Failed to consume counted crashed acks', { sessionId: session.id, err });
    } finally {
      if (ownsDb) useDb?.close();
    }
  }
}

function parkIfFailClosed(
  inDb: Database.Database,
  session: Session,
  msg: { id: string; tries: number },
  reason: string,
): boolean {
  if (getMessageReplayPolicy(inDb, msg.id) !== 'park') return false;
  markMessagePaused(inDb, msg.id);
  log.warn('Parked fail-closed task instead of retrying', {
    messageId: msg.id,
    sessionId: session.id,
    reason,
    tries: msg.tries,
  });
  recordRuntimeEvent({
    severity: 'warn',
    summary: 'Task parked (fail-closed replay policy)',
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    detail: { kind: 'schedule.task-parked', messageId: msg.id, reason, tries: msg.tries },
  });
  notifySweepCronFailure(
    session,
    inDb,
    {
      messageId: msg.id,
      reason: `${reason} — parked (fail-closed replay policy); resume with resume_task`,
      tries: msg.tries,
    },
    'park path',
  );
  return true;
}

export function resetStuckProcessingRows(
  inDb: Database.Database,
  outDb: Database.Database,
  session: Session,
  reason: string,
  writableOutDb?: Database.Database,
): void {
  const claims = getProcessingClaims(outDb);
  const now = Date.now();
  for (const { message_id } of claims) {
    const msg = getMessageForRetry(inDb, message_id, 'pending');
    if (!msg) continue;

    if (msg.processAfter && parseSqliteUtc(msg.processAfter) > now) continue;

    if (parkIfFailClosed(inDb, session, msg, reason)) continue;

    if (msg.tries >= MAX_TRIES) {
      markMessageFailed(inDb, msg.id);
      log.warn('Message marked as failed after max retries', {
        messageId: msg.id,
        sessionId: session.id,
        reason,
      });
      recordRuntimeEvent({
        severity: 'error',
        summary: 'Schedule task failed (max retries)',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        detail: {
          kind: 'schedule.task-failed-after-max-retries',
          messageId: msg.id,
          reason,
          tries: msg.tries,
        },
      });
      notifySweepCronFailure(session, inDb, { messageId: msg.id, reason, tries: msg.tries }, 'stuck/ceiling path');
    } else {
      const backoffMs = nextDelayMs(msg.tries + 1, { baseMs: BACKOFF_BASE_MS, capMs: BACKOFF_CAP_MS });
      const backoffSec = Math.floor(backoffMs / 1000);
      retryWithBackoff(inDb, msg.id, backoffSec);
      log.info('Reset stale message with backoff', {
        messageId: msg.id,
        tries: msg.tries,
        backoffMs,
        reason,
      });
      recordRuntimeEvent({
        severity: 'info',
        summary: 'Schedule task reset with backoff',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        detail: {
          kind: 'schedule.task-reset-with-backoff',
          messageId: msg.id,
          nextAt: new Date(Date.now() + backoffMs).toISOString(),
          claimAgeMs: 0,
        },
      });
    }
  }

  if (claims.length > 0) {
    const ownsDb = !writableOutDb;
    let useDb: Database.Database | null = writableOutDb ?? null;
    try {
      if (!useDb) useDb = openOutboundDbRw(session.agent_group_id, session.id);
      const cleared = deleteOrphanProcessingClaims(useDb);
      if (cleared > 0) {
        log.info('Cleared orphan processing claims', { sessionId: session.id, cleared, reason });
      }
    } catch (err) {
      log.warn('Failed to clear orphan processing claims', { sessionId: session.id, err });
    } finally {
      if (ownsDb) useDb?.close();
    }
  }
}
