import type Database from 'better-sqlite3';

import { getRunningSessions, getActiveSessions } from '../../shared/db/sessions.js';
import { selectActivePollSessions } from './delivery-prompt.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { sessionMaySendTo } from '../destinations/session-destinations.js';
import {
  getDueOutboundMessages,
  getCompletedDeliveryIds,
  getDeliveryPartProgress,
  getDeliveryStates,
  markDelivered,
  markDeliveryRetrying,
  migrateDeliveredTable,
  type DeliveryState,
} from '../../shared/db/session-db.js';
import { applyDelayedDeliveryPrefix, nextRetryIso, summarizeDeliveryError } from './delivery-retry.js';
import { cancelDelivery } from '../../shared/db/session-db.js';
import { claimDeadTargetProbe, clearDeadTarget, getDeadTarget, markDeadTarget } from '../../shared/db/dead-targets.js';
import { DeadTargetDeliveryError, PermanentDeliveryError, RetryAfterDeliveryError } from './delivery-errors.js';
import { harvestRuntimeEventsPendingDir, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { isLegitimateDbMissing } from '../../shared/util/legitimate-missing.js';
import { log } from '../../shared/log.js';
import { recordDeliveredHostMessage } from './delivery-host-sent.js';
import { invalidateSnapshotCache } from '../runtime-board/snapshot-cache.js';
import {
  clearOutbox,
  clearHostOutboundPendingFile,
  openOutboundDb,
  readHostOutboundPending,
  readOutboxFiles,
  runtimeEventsPendingDir,
} from '../session/session-manager.js';
import { getDeliveryAdapter } from './delivery-adapter.js';
import { sendChannelChatMessage } from './delivery-chat-send.js';
import type { Session } from '../../shared/types.js';
import type { DeliveryActionContext } from '../../shared/contracts/delivery-action.js';
import type { DeliveryPolicy } from '../../shared/contracts/delivery-policy.js';
import {
  admitDeliveryMessage,
  completeDeliveryPolicyAttempt,
  completeSkippedDeliveryPolicyAttempt,
  createDeliveryPolicyAttempt,
  internalDeliveryResult,
  runDeliveryPolicyStage,
  withSessionInboundDb,
  type DeliveryMessageAdmission,
  type DeliveryMessageResult,
  type DeliveryPolicyAttemptRef,
} from './delivery-policy-runtime.js';
import { channelSendLedger, reportUnknownChannelSends, sealInterruptedChannelSends } from './delivery-effects.js';
import {
  assertDeliveryActionRegistryPublished,
  resolveDeliveryAction,
} from '../extension-runtime/hooks/delivery-actions.js';
import { pauseTypingRefreshAfterDelivery } from '../typing/typing-refresh.js';
import { endPreview, sealPreview, startPreviewPresenter, stopPreviewPresenter } from '../preview/preview-presenter.js';
import { authorizeTestDeliveryCapture, TEST_DELIVERY_CAPTURE_CHANNEL } from './test-delivery-capture.js';
import { deliverChannelOutboundKind, settleExtensionOutboundKind } from './delivery-extension-kinds.js';
import { isAgentErrorContent } from '../../shared/contracts/shared/outbound-content.js';

const ACTIVE_POLL_MS = 1000;
const SWEEP_POLL_MS = 60_000;

export { installChannelOutboundKinds, installOutboundKinds } from './delivery-extension-kinds.js';

export const MAX_DELIVERY_ATTEMPTS = 50;

const DEAD_TARGET_PROBE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const DEAD_TARGET_SHORT_CIRCUIT = 'dead-target-short-circuit';

function isDeadTargetInCooldown(channelType: string, platformId: string): boolean {
  if (!getDeadTarget(channelType, platformId)) return false;
  return !claimDeadTargetProbe(channelType, platformId, DEAD_TARGET_PROBE_COOLDOWN_MS);
}

export { measureChannelLength, splitMarkdownForDelivery } from './delivery-segmentation.js';

const inflightDeliveries = new Set<string>();

let activePolling = false;
let sweepPolling = false;
let activePollTimer: ReturnType<typeof setTimeout> | undefined;
let sweepPollTimer: ReturnType<typeof setTimeout> | undefined;
let activePollPromise: Promise<void> | undefined;
let sweepPollPromise: Promise<void> | undefined;
let activePollGeneration = 0;
let sweepPollGeneration = 0;
let deliveryPollStopPromise: Promise<void> | undefined;
let deliveryPollStopping = false;
let finalDeliveryDrainPromise: Promise<FinalDeliveryDrainResult> | undefined;
let lastStartedDeliveryPolicy: Readonly<DeliveryPolicy> | undefined;

export interface FinalDeliveryDrainResult {
  sessionsVisited: number;
  deadlineReached: boolean;
}

export interface DeliveryPollsHandle {
  stopScheduling(): void;
  waitForCurrent(): Promise<void>;
  finalDrain(options: { deadlineAt: number }): Promise<FinalDeliveryDrainResult>;
  stop(): Promise<void>;
}

const deliveryPollsHandle = Object.freeze({
  stopScheduling: () => stopSchedulingDeliveryPolls(),
  waitForCurrent: () => waitForCurrentDeliveryPolls(),
  finalDrain: (options: { deadlineAt: number }) => finalDrainDelivery(options),
  stop: () => stopDeliveryPolls(),
}) satisfies DeliveryPollsHandle;

const passThroughDeliveryPolicy = Object.freeze({
  componentId: 'host:pass-through',
  async afterContentParsed(input) {
    return { decision: 'continue', ...input };
  },
  async afterDestinationAuthorized(input) {
    return { decision: 'continue', ...input };
  },
  async beforeChannelSend(input) {
    return { decision: 'continue', ...input };
  },
  async completeAttempt({ attempt }) {
    if (attempt.outcome === 'accepted' || attempt.outcome === 'captured') {
      await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
    }
  },
} satisfies DeliveryPolicy);

export { getDeliveryAdapter, setDeliveryAdapter } from './delivery-adapter.js';
export type { ChannelDeliveryAdapter } from './delivery-adapter.js';

export { enqueueApprovalCardForRetry } from './delivery-approval-card.js';

export function startActiveDeliveryPoll(policy: Readonly<DeliveryPolicy> = passThroughDeliveryPolicy): void {
  if (activePolling) return;
  if (deliveryPollStopping || finalDeliveryDrainPromise) {
    throw new Error('Cannot start delivery polls while their previous stop is still pending');
  }
  assertDeliveryActionRegistryPublished();
  deliveryPollStopPromise = undefined;
  activePolling = true;
  const generation = ++activePollGeneration;
  startActivePollTick(policy, generation);
}

export function startSweepDeliveryPoll(policy: Readonly<DeliveryPolicy> = passThroughDeliveryPolicy): void {
  if (sweepPolling) return;
  if (deliveryPollStopping || finalDeliveryDrainPromise) {
    throw new Error('Cannot start delivery polls while their previous stop is still pending');
  }
  assertDeliveryActionRegistryPublished();
  deliveryPollStopPromise = undefined;
  sweepPolling = true;
  const generation = ++sweepPollGeneration;
  startSweepPollTick(policy, generation);
}

export function startDeliveryPolls(policy: Readonly<DeliveryPolicy> = passThroughDeliveryPolicy): DeliveryPollsHandle {
  lastStartedDeliveryPolicy = policy;
  startActiveDeliveryPoll(policy);
  startSweepDeliveryPoll(policy);
  startPreviewPresenter(getRunningSessions);
  return deliveryPollsHandle;
}

async function runDeliveryPoll(opts: {
  isEnabled: () => boolean;
  getSessions: () => Session[];
  sessionsFailedMessage: string;
  pollSource: 'active' | 'sweep';
  policy: Readonly<DeliveryPolicy>;
}): Promise<void> {
  if (!opts.isEnabled()) return;

  let sessions: Session[];
  try {
    sessions = opts.getSessions();
  } catch (err) {
    log.error(opts.sessionsFailedMessage, { err, pollSource: opts.pollSource });
    return;
  }
  for (const session of sessions) {
    try {
      await deliverSessionMessages(session, opts.policy);
    } catch (err) {
      log.error(`deliverSessionMessages failed (${opts.pollSource} poll)`, {
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        pollSource: opts.pollSource,
        err,
      });
    }
  }
}

function startActivePollTick(policy: Readonly<DeliveryPolicy>, generation: number): void {
  if (!activePolling || activePollGeneration !== generation) return;
  if (activePollPromise) {
    void activePollPromise.then(
      () => startActivePollTick(policy, generation),
      () => startActivePollTick(policy, generation),
    );
    return;
  }

  const current = runDeliveryPoll({
    isEnabled: () => activePolling,
    getSessions: () => selectActivePollSessions((id) => inflightDeliveries.has(id)),
    sessionsFailedMessage: 'Active delivery poll: listing sessions failed',
    pollSource: 'active',
    policy,
  });
  activePollPromise = current;
  void current.then(
    () => finishActivePollTick(current, policy, generation),
    () => finishActivePollTick(current, policy, generation),
  );
}

function finishActivePollTick(current: Promise<void>, policy: Readonly<DeliveryPolicy>, generation: number): void {
  if (activePollPromise === current) activePollPromise = undefined;
  if (!activePolling || activePollGeneration !== generation) return;
  activePollTimer = setTimeout(() => {
    activePollTimer = undefined;
    startActivePollTick(policy, generation);
  }, ACTIVE_POLL_MS);
}

function startSweepPollTick(policy: Readonly<DeliveryPolicy>, generation: number): void {
  if (!sweepPolling || sweepPollGeneration !== generation) return;
  if (sweepPollPromise) {
    void sweepPollPromise.then(
      () => startSweepPollTick(policy, generation),
      () => startSweepPollTick(policy, generation),
    );
    return;
  }

  const current = (async () => {
    await runDeliveryPoll({
      isEnabled: () => sweepPolling,
      getSessions: getActiveSessions,
      sessionsFailedMessage: 'Sweep delivery poll: getActiveSessions failed',
      pollSource: 'sweep',
      policy,
    });
  })();
  sweepPollPromise = current;
  void current.then(
    () => finishSweepPollTick(current, policy, generation),
    () => finishSweepPollTick(current, policy, generation),
  );
}

function finishSweepPollTick(current: Promise<void>, policy: Readonly<DeliveryPolicy>, generation: number): void {
  if (sweepPollPromise === current) sweepPollPromise = undefined;
  if (!sweepPolling || sweepPollGeneration !== generation) return;
  sweepPollTimer = setTimeout(() => {
    sweepPollTimer = undefined;
    startSweepPollTick(policy, generation);
  }, SWEEP_POLL_MS);
}

export async function deliverSessionMessages(
  session: Session,
  policy: Readonly<DeliveryPolicy> = passThroughDeliveryPolicy,
  options: { deadlineAt?: number } = {},
): Promise<void> {
  if (inflightDeliveries.has(session.id)) return;
  inflightDeliveries.add(session.id);

  try {
    await drainSession(session, policy, options.deadlineAt);
  } finally {
    inflightDeliveries.delete(session.id);
  }
}

async function drainSession(session: Session, policy: Readonly<DeliveryPolicy>, deadlineAt?: number): Promise<void> {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  let outDb: Database.Database;
  try {
    outDb = openOutboundDb(agentGroup.id, session.id);
  } catch (err) {
    if (isLegitimateDbMissing(err)) return;
    log.error('drainSession: session DB unreadable; skipping this tick', {
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      err,
    });
    recordRuntimeEvent({
      severity: 'error',
      summary: 'Session DB unreadable; delivery drain skipped',
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      detail: {
        kind: 'observability.event-write-failed',
        originalKind: 'session-db-unreadable',
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return;
  }

  try {
    try {
      const result = harvestRuntimeEventsPendingDir(runtimeEventsPendingDir(agentGroup.id, session.id));
      if (result.harvested > 0 || result.skippedDuplicate > 0) {
        invalidateSnapshotCache();
      }
    } catch (err) {
      log.warn('harvestRuntimeEventsPendingDir failed (continuing drain)', {
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        err,
      });
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'runtime_events harvest failed; delivery main work continued',
        agentGroupId: session.agent_group_id,
        sessionId: session.id,
        detail: {
          kind: 'observability.event-write-failed',
          originalKind: 'runtime-events-harvest-failed',
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }

    const dbDue = getDueOutboundMessages(outDb);
    const hostQueued = readHostOutboundPending(agentGroup.id, session.id);
    const hostFilesByMessageId = new Map<string, string[]>();
    for (const { message, filePath } of hostQueued)
      hostFilesByMessageId.set(message.id, [...(hostFilesByMessageId.get(message.id) ?? []), filePath]);
    const allDueById = new Map(dbDue.map((message) => [message.id, message]));
    for (const entry of hostQueued) {
      if (!allDueById.has(entry.message.id)) allDueById.set(entry.message.id, entry.message);
    }
    const allDue = [...allDueById.values()];
    if (allDue.length === 0) return;

    const { completed, deliveryStates, deliveryParts, unknownSends } = await withSessionInboundDb(
      agentGroup.id,
      session.id,
      (inDb) => {
        migrateDeliveredTable(inDb);
        const unknownSends = sealInterruptedChannelSends(inDb);
        return {
          completed: getCompletedDeliveryIds(inDb),
          deliveryStates: getDeliveryStates(inDb),
          deliveryParts: getDeliveryPartProgress(inDb),
          unknownSends,
        };
      },
    );
    reportUnknownChannelSends(session, unknownSends);
    const now = new Date();
    const clearHostFileForMessage = (messageId: string): void => {
      const filePaths = hostFilesByMessageId.get(messageId);
      if (!filePaths) return;
      for (const filePath of filePaths) {
        try {
          clearHostOutboundPendingFile(filePath);
        } catch (err) {
          log.warn('Failed to clear host outbound queue file', {
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
            messageId,
            filePath,
            err,
          });
        }
      }
      hostFilesByMessageId.delete(messageId);
    };
    for (const entry of hostQueued) {
      if (completed.has(entry.message.id)) clearHostFileForMessage(entry.message.id);
    }
    const undelivered = allDue.filter((m) => {
      if (completed.has(m.id)) return false;
      const state = deliveryStates.get(m.id);
      if (!state) return true;
      if (state.status === 'blocked') return false;
      if (state.status === 'failed') return true;
      if (state.status !== 'retrying') return true;
      if (!state.next_attempt_at) return true;
      return Date.parse(state.next_attempt_at) <= now.getTime();
    });
    if (undelivered.length === 0) return;

    for (const msg of undelivered) {
      const completedParts = deliveryParts.get(msg.id) ?? new Map<string, string | null>();
      const admission = admitDeliveryMessage({
        deadlineAt,
        completedParts,
        ledger: channelSendLedger(msg.id, (fn) => withSessionInboundDb(agentGroup.id, session.id, fn)),
      });
      if (!admission) break;
      const policyAttemptRef: DeliveryPolicyAttemptRef = { current: null };
      try {
        const cancellationReason = policy.cancelBeforeAttempt?.(msg.id, session);
        if (cancellationReason) {
          await withSessionInboundDb(agentGroup.id, session.id, (inDb) => {
            cancelDelivery(inDb, msg.id, cancellationReason);
          });
          clearHostFileForMessage(msg.id);
          log.info('Cancelled expired state notification before delivery', {
            messageId: msg.id,
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
          });
          continue;
        }

        if (await settleExtensionOutboundKind(msg, session, deliveryStates.get(msg.id)?.attempts ?? 0)) continue;
        const testCapture =
          msg.kind !== 'system'
            ? authorizeTestDeliveryCapture({
                channelType: msg.channel_type,
                platformId: msg.platform_id,
                inReplyTo: msg.in_reply_to,
              })
            : null;
        if (msg.kind !== 'system' && msg.channel_type !== 'agent') await sealPreview(session);
        const state = deliveryStates.get(msg.id);
        const contentForDelivery =
          testCapture || completedParts.size > 0
            ? msg.content
            : applyDelayedDeliveryPrefix({
                rawContent: msg.content,
                attempts: state?.attempts ?? 0,
                generatedAt:
                  'timestamp' in msg && typeof msg.timestamp === 'string' ? msg.timestamp : new Date().toISOString(),
                userVisible: msg.kind !== 'system' && msg.channel_type !== 'agent',
              });
        const result = await deliverMessage(
          { ...msg, content: contentForDelivery },
          session,
          policy,
          policyAttemptRef,
          testCapture?.token ?? null,
          admission,
        );
        let markedDelivered = result.markedDelivered;
        if (result.policyAttempt && !result.policyAttempt.completionInvoked) {
          markedDelivered = await completeDeliveryPolicyAttempt({
            attempt: result.policyAttempt,
            session,
            outcome: result.outcome,
            firstPlatformMessageId: result.platformMsgId ?? null,
            finalPlatformMessageId: result.finalPlatformMsgId ?? null,
          });
        }
        if (result.outcome === 'captured') {
          clearHostFileForMessage(msg.id);
          if (!result.visible) continue;
          recordRuntimeEvent({
            severity: 'info',
            summary: 'Inject-test reply captured internally',
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
            detail: {
              kind: 'delivery.test-captured',
              messageId: msg.id,
              channelType: TEST_DELIVERY_CAPTURE_CHANNEL,
            },
          });
          log.info('Inject-test reply captured internally', {
            messageId: msg.id,
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
          });
          continue;
        }
        if (msg.channel_type && msg.platform_id && result.visible) {
          clearDeadTarget(msg.channel_type, msg.platform_id);
        }
        if (!markedDelivered) {
          await withSessionInboundDb(agentGroup.id, session.id, (inDb) => {
            markDelivered(inDb, msg.id, result.platformMsgId ?? null, {
              channelType: msg.channel_type,
              platformId: msg.platform_id,
              threadId: msg.thread_id,
            });
          });
        }
        if (result.visible && hostFilesByMessageId.has(msg.id) && !dbDue.some((row) => row.id === msg.id))
          await recordDeliveredHostMessage(session, msg, (fn) => withSessionInboundDb(agentGroup.id, session.id, fn));
        clearHostFileForMessage(msg.id);

        if (msg.kind !== 'system' && msg.channel_type !== 'agent' && result.visible) {
          pauseTypingRefreshAfterDelivery(session.id);
          endPreview(session);
        }

        if (result.visible) {
          const writtenAtMs = 'timestamp' in msg && typeof msg.timestamp === 'string' ? Date.parse(msg.timestamp) : NaN;
          const latencyMs = Number.isFinite(writtenAtMs) ? Math.max(0, Date.now() - writtenAtMs) : 0;
          recordRuntimeEvent({
            severity: 'info',
            summary: 'Message delivered',
            agentGroupId: session.agent_group_id,
            sessionId: session.id,
            detail: {
              kind: 'delivery.delivered',
              messageId: msg.id,
              channelType: msg.channel_type ?? 'unknown',
              latencyMs,
              attempts: (deliveryStates.get(msg.id)?.attempts ?? 0) + 1,
            },
          });
        }
      } catch (err) {
        if (err instanceof PermanentDeliveryError) {
          const summary = summarizeDeliveryError(err);
          if (
            err instanceof DeadTargetDeliveryError &&
            err.reason !== DEAD_TARGET_SHORT_CIRCUIT &&
            msg.channel_type &&
            msg.platform_id
          ) {
            markDeadTarget(msg.channel_type, msg.platform_id, summary);
          }
          await withSessionInboundDb(agentGroup.id, session.id, (inDb) => {
            cancelDelivery(inDb, msg.id, `permanent: ${summary}`);
          });
          clearHostFileForMessage(msg.id);
          const cancelledAttempts = (deliveryStates.get(msg.id)?.attempts ?? 0) + 1;
          deliveryStates.set(msg.id, cancelledDeliveryState(msg, cancelledAttempts, `permanent: ${summary}`));
          recordRuntimeEvent({
            severity: 'error',
            summary: `Permanent delivery cancel: ${err.message.slice(0, 120)}`,
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
            detail: {
              kind: 'delivery.permanent-cancelled',
              messageId: msg.id,
              reason: err.reason,
              errorClass: err.errorClass,
              throwSite: err.throwSite,
              attempts: cancelledAttempts,
              ...err.evidence,
            },
          });
          log.warn('Message delivery cancelled (permanent)', {
            messageId: msg.id,
            sessionId: session.id,
            reason: err.reason,
            errorClass: err.errorClass,
            throwSite: err.throwSite,
          });
          await completeFailedAttempt(policyAttemptRef, session, msg.id, 'permanent-cancelled', err, summary);
          continue;
        }

        const previousAttempts = deliveryStates.get(msg.id)?.attempts ?? 0;
        const attempts = previousAttempts + 1;

        if (attempts > MAX_DELIVERY_ATTEMPTS) {
          const summary = summarizeDeliveryError(err);
          await withSessionInboundDb(agentGroup.id, session.id, (inDb) => {
            cancelDelivery(inDb, msg.id, `attempts-exceeded: ${summary}`);
          });
          clearHostFileForMessage(msg.id);
          deliveryStates.set(msg.id, cancelledDeliveryState(msg, attempts, `attempts-exceeded: ${summary}`));
          recordRuntimeEvent({
            severity: 'error',
            summary: `Delivery attempts exceeded (${attempts}): ${summary.slice(0, 100)}`,
            sessionId: session.id,
            agentGroupId: session.agent_group_id,
            detail: {
              kind: 'delivery.permanent-cancelled',
              messageId: msg.id,
              reason: 'attempts-exceeded',
              errorClass: err instanceof Error ? err.name : 'Unknown',
              throwSite: 'src/core/delivery/delivery.ts:catch-MAX',
              attempts,
              ...(err instanceof PermanentDeliveryError ? err.evidence : undefined),
            },
          });
          log.error('Message delivery cancelled (attempts exceeded)', {
            messageId: msg.id,
            sessionId: session.id,
            attempts,
            err: summary,
          });
          await completeFailedAttempt(policyAttemptRef, session, msg.id, 'attempts-exceeded', err, summary);
          continue;
        }

        const retryStartedAt = new Date();
        const backoffAttemptAt = nextRetryIso(retryStartedAt, attempts);
        const platformAttemptAt =
          err instanceof RetryAfterDeliveryError && err.retryAfterMs !== null
            ? retryStartedAt.getTime() + err.retryAfterMs
            : Number.NEGATIVE_INFINITY;
        const nextAttemptAt = new Date(Math.max(Date.parse(backoffAttemptAt), platformAttemptAt)).toISOString();
        const lastError = summarizeDeliveryError(err);

        await withSessionInboundDb(agentGroup.id, session.id, (inDb) => {
          markDeliveryRetrying(inDb, {
            messageOutId: msg.id,
            attempts,
            nextAttemptAt,
            lastError,
          });
        });
        deliveryStates.set(msg.id, {
          message_out_id: msg.id,
          platform_message_id: null,
          channel_type: msg.channel_type,
          platform_id: msg.platform_id,
          thread_id: msg.thread_id,
          status: 'retrying',
          delivered_at: new Date().toISOString(),
          attempts,
          next_attempt_at: nextAttemptAt,
          last_attempt_at: new Date().toISOString(),
          last_error: lastError,
        } satisfies DeliveryState);
        log.warn('Message delivery failed, scheduled retry', {
          messageId: msg.id,
          sessionId: session.id,
          attempts,
          nextAttemptAt,
          channelType: msg.channel_type,
          platformId: msg.platform_id,
          threadId: msg.thread_id,
          err: lastError,
        });
        const colonIdx = lastError.indexOf(':');
        const errorClass = colonIdx > 0 ? lastError.slice(0, colonIdx) : 'unknown';
        recordRuntimeEvent({
          severity: 'warn',
          summary: `Delivery retry scheduled (${errorClass})`,
          agentGroupId: session.agent_group_id,
          sessionId: session.id,
          detail: {
            kind: 'delivery.retry-scheduled',
            messageId: msg.id,
            attempts,
            nextAttemptAt,
            errorClass,
            errorMessage: lastError,
            channelType: msg.channel_type ?? undefined,
            throwSite: 'src/core/delivery/delivery.ts:deliverMessage',
          },
        });
        await completeFailedAttempt(policyAttemptRef, session, msg.id, 'retry', err, lastError);
      }
    }
  } finally {
    outDb.close();
  }
}

const FAILED_COMPLETION_OUTCOMES = {
  'permanent-cancelled': { outcome: 'permanent-cancelled', label: 'permanent-cancel' },
  'attempts-exceeded': { outcome: 'permanent-cancelled', label: 'attempts-exceeded' },
  retry: { outcome: 'retrying', label: 'retry' },
} as const;

async function completeFailedAttempt(
  ref: DeliveryPolicyAttemptRef,
  session: Session,
  messageId: string,
  failure: keyof typeof FAILED_COMPLETION_OUTCOMES,
  error: unknown,
  errorSummary: string,
): Promise<void> {
  const attempt = ref.current;
  if (!attempt || attempt.completionInvoked) return;
  const { outcome, label } = FAILED_COMPLETION_OUTCOMES[failure];
  try {
    await completeDeliveryPolicyAttempt({
      attempt,
      session,
      outcome,
      firstPlatformMessageId: null,
      finalPlatformMessageId: null,
      error,
      errorSummary,
    });
  } catch (completionErr) {
    log.warn(`Delivery policy ${label} completion failed`, {
      messageId,
      sessionId: session.id,
      componentId: attempt.policy.componentId,
      err: completionErr,
    });
  }
}

function cancelledDeliveryState(
  msg: { id: string; channel_type: string | null; platform_id: string | null; thread_id: string | null },
  attempts: number,
  lastError: string,
): DeliveryState {
  const now = new Date().toISOString();
  return {
    message_out_id: msg.id,
    platform_message_id: null,
    channel_type: msg.channel_type,
    platform_id: msg.platform_id,
    thread_id: msg.thread_id,
    status: 'cancelled',
    delivered_at: now,
    attempts,
    next_attempt_at: null,
    last_attempt_at: now,
    last_error: lastError,
  } satisfies DeliveryState;
}

async function deliverMessage(
  msg: {
    id: string;
    kind: string;
    platform_id: string | null;
    channel_type: string | null;
    thread_id: string | null;
    content: string;
    in_reply_to: string | null;
  },
  session: Session,
  policy: Readonly<DeliveryPolicy>,
  policyAttemptRef: DeliveryPolicyAttemptRef,
  captureToken: string | null,
  admission: DeliveryMessageAdmission,
): Promise<DeliveryMessageResult> {
  let content = JSON.parse(msg.content) as Record<string, unknown>;

  if (msg.kind === 'system') {
    await handleSystemAction(content, session, { messageId: msg.id });
    return internalDeliveryResult();
  }

  const policyAttempt = createDeliveryPolicyAttempt(policy, msg, content, admission);
  policyAttemptRef.current = policyAttempt;

  const parsedResult = await runDeliveryPolicyStage(policyAttempt, 'afterContentParsed', session);
  if (parsedResult.decision === 'skip') {
    return completeSkippedDeliveryPolicyAttempt({
      attempt: policyAttempt,
      stageResult: parsedResult,
      session,
      captureToken,
    });
  }

  if (captureToken !== null) {
    const authorizedResult = await runDeliveryPolicyStage(policyAttempt, 'afterDestinationAuthorized', session);
    if (authorizedResult.decision === 'skip') {
      return completeSkippedDeliveryPolicyAttempt({
        attempt: policyAttempt,
        stageResult: authorizedResult,
        session,
        captureToken,
      });
    }
    const sendResult = await runDeliveryPolicyStage(policyAttempt, 'beforeChannelSend', session);
    if (sendResult.decision === 'skip') {
      return completeSkippedDeliveryPolicyAttempt({
        attempt: policyAttempt,
        stageResult: sendResult,
        session,
        captureToken,
      });
    }
    const platformMsgId = `inject-test:${captureToken}`;
    const markedDelivered = await completeDeliveryPolicyAttempt({
      attempt: policyAttempt,
      session,
      outcome: 'captured',
      firstPlatformMessageId: platformMsgId,
      finalPlatformMessageId: platformMsgId,
    });
    return {
      platformMsgId,
      finalPlatformMsgId: platformMsgId,
      markedDelivered,
      visible: true,
      outcome: 'captured',
      policyAttempt,
    };
  }

  if (!getDeliveryAdapter()) {
    throw new Error(`no delivery adapter configured for channel message ${msg.id}`);
  }

  if (msg.channel_type && msg.platform_id) {
    const mg = getMessagingGroupByPlatform(msg.channel_type, msg.platform_id);
    if (!mg) {
      throw new PermanentDeliveryError(
        `unknown messaging group for ${msg.channel_type}/${msg.platform_id} (message ${msg.id})`,
        {
          reason: 'unknown-messaging-group',
          throwSite: 'src/core/delivery/delivery.ts:deliverMessage:unknown-messaging-group',
          errorClass: 'ConfigError',
        },
      );
    }
    if (!sessionMaySendTo(session, { type: 'channel', messagingGroupId: mg.id })) {
      throw new PermanentDeliveryError(
        `unauthorized channel destination: session ${session.id} of ${session.agent_group_id} cannot send to ${mg.channel_type}/${mg.platform_id}`,
        {
          reason: 'unauthorized-destination',
          throwSite: 'src/core/delivery/delivery.ts:deliverMessage:unauthorized-destination',
          errorClass: 'AuthorizationError',
        },
      );
    }
  }

  const authorizedResult = await runDeliveryPolicyStage(policyAttempt, 'afterDestinationAuthorized', session);
  content = policyAttempt.message.content;
  if (authorizedResult.decision === 'skip') {
    return completeSkippedDeliveryPolicyAttempt({
      attempt: policyAttempt,
      stageResult: authorizedResult,
      session,
      captureToken,
    });
  }

  if (!msg.channel_type || !msg.platform_id) {
    if (msg.kind === 'chat' && isAgentErrorContent(content)) {
      const agentText = typeof content.text === 'string' ? content.text : '';
      recordRuntimeEvent({
        severity: 'error',
        summary: `Scheduled agent turn crashed with no channel to report to: ${agentText.slice(0, 120)}`,
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        detail: {
          kind: 'observability.event-write-failed',
          originalKind: 'agent-scheduled-turn-crash',
          error: agentText.slice(0, 500) || `crashed turn for message ${msg.id}`,
        },
      });
      log.error('Scheduled agent turn crashed; no routing to deliver error chat', {
        messageId: msg.id,
        sessionId: session.id,
        agentGroupId: session.agent_group_id,
        agentText: agentText.slice(0, 300),
      });
    }
    throw new PermanentDeliveryError(`message missing routing fields for channel delivery ${msg.id}`, {
      reason: 'missing-routing-fields',
      throwSite: 'src/core/delivery/delivery.ts:deliverMessage:missing-routing-fields',
      errorClass: 'PayloadError',
    });
  }

  if (isDeadTargetInCooldown(msg.channel_type, msg.platform_id)) {
    throw new DeadTargetDeliveryError(
      `channel target previously classified dead: ${msg.channel_type}/${msg.platform_id}`,
      {
        reason: DEAD_TARGET_SHORT_CIRCUIT,
        throwSite: 'src/core/delivery/delivery.ts:deliverMessage',
        errorClass: 'DeadTargetError',
      },
    );
  }

  const channelKindResult = await deliverChannelOutboundKind({
    msg: { ...msg, channel_type: msg.channel_type, platform_id: msg.platform_id },
    session,
    policyAttempt,
    captureToken,
    admission,
  });
  if (channelKindResult) return channelKindResult;

  const files =
    Array.isArray(content.files) && content.files.length > 0
      ? readOutboxFiles(session.agent_group_id, session.id, msg.id, content.files as string[])
      : undefined;

  const sendResult = await runDeliveryPolicyStage(policyAttempt, 'beforeChannelSend', session);
  content = policyAttempt.message.content;
  if (sendResult.decision === 'skip') {
    return completeSkippedDeliveryPolicyAttempt({
      attempt: policyAttempt,
      stageResult: sendResult,
      session,
      captureToken,
    });
  }

  const chatSend = await sendChannelChatMessage({
    msg: {
      id: msg.id,
      kind: msg.kind,
      channel_type: msg.channel_type,
      platform_id: msg.platform_id,
      thread_id: msg.thread_id,
      in_reply_to: msg.in_reply_to,
    },
    content,
    presentation: policyAttempt.presentation,
    admission,
    files,
    session,
  });
  const platformMsgId = chatSend.platformMsgId;
  const finalPlatformMsgId = chatSend.finalPlatformMsgId;
  const deliveredFiles = chatSend.deliveredFiles;

  const markedDelivered = await completeDeliveryPolicyAttempt({
    attempt: policyAttempt,
    session,
    outcome: 'accepted',
    firstPlatformMessageId: platformMsgId ?? null,
    finalPlatformMessageId: finalPlatformMsgId ?? platformMsgId ?? null,
    cache: { text: typeof content.text === 'string' ? content.text : msg.content },
  });

  log.info('Message delivered', {
    id: msg.id,
    channelType: msg.channel_type,
    platformId: msg.platform_id,
    platformMsgId,
    fileCount: deliveredFiles?.length,
  });

  try {
    clearOutbox(session.agent_group_id, session.id, msg.id, deliveredFiles);
  } catch (err) {
    log.warn('Failed to clear delivered message outbox', {
      messageId: msg.id,
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      err,
    });
  }

  return {
    platformMsgId,
    finalPlatformMsgId,
    markedDelivered,
    visible: true,
    outcome: 'accepted',
    policyAttempt,
  };
}

async function handleSystemAction(
  content: Record<string, unknown>,
  session: Session,
  context: DeliveryActionContext,
): Promise<void> {
  const action = content.action as string;
  log.info('System action from agent', { sessionId: session.id, action });

  const handler = resolveDeliveryAction(action);
  if (handler) {
    await handler(content, session, context);
    return;
  }

  log.warn('Unknown system action', {
    action,
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    messageId: context.messageId,
  });
}

export function stopSchedulingDeliveryPolls(): void {
  if (deliveryPollStopping || (!activePolling && !sweepPolling)) return;
  deliveryPollStopping = true;
  activePolling = false;
  sweepPolling = false;
  activePollGeneration += 1;
  sweepPollGeneration += 1;
  if (activePollTimer) clearTimeout(activePollTimer);
  if (sweepPollTimer) clearTimeout(sweepPollTimer);
  activePollTimer = undefined;
  sweepPollTimer = undefined;
  stopPreviewPresenter();
}

export function waitForCurrentDeliveryPolls(): Promise<void> {
  if (deliveryPollStopPromise) return deliveryPollStopPromise;
  stopSchedulingDeliveryPolls();

  deliveryPollStopPromise = Promise.all([activePollPromise, sweepPollPromise].filter(Boolean))
    .then(() => undefined)
    .finally(() => {
      deliveryPollStopping = false;
    });
  return deliveryPollStopPromise;
}

export function stopDeliveryPolls(): Promise<void> {
  stopSchedulingDeliveryPolls();
  return waitForCurrentDeliveryPolls();
}

export function finalDrainDelivery(options: { deadlineAt: number }): Promise<FinalDeliveryDrainResult> {
  if (finalDeliveryDrainPromise) return finalDeliveryDrainPromise;
  const policy = lastStartedDeliveryPolicy ?? passThroughDeliveryPolicy;

  finalDeliveryDrainPromise = (async () => {
    stopSchedulingDeliveryPolls();
    await waitForCurrentDeliveryPolls();

    let sessions: Session[];
    try {
      sessions = getActiveSessions();
    } catch (err) {
      log.error('Final delivery drain: getActiveSessions failed', { err });
      return { sessionsVisited: 0, deadlineReached: Date.now() >= options.deadlineAt };
    }

    let sessionsVisited = 0;
    for (const session of sessions) {
      if (Date.now() >= options.deadlineAt) break;
      sessionsVisited += 1;
      try {
        await deliverSessionMessages(session, policy, { deadlineAt: options.deadlineAt });
      } catch (err) {
        log.error('deliverSessionMessages failed (final shutdown drain)', {
          sessionId: session.id,
          agentGroupId: session.agent_group_id,
          err,
        });
      }
    }

    return {
      sessionsVisited,
      deadlineReached: Date.now() >= options.deadlineAt,
    };
  })().finally(() => {
    finalDeliveryDrainPromise = undefined;
  });
  return finalDeliveryDrainPromise;
}
