import fs from 'fs';
import path from 'path';

import type { HookFailureSink } from '@shared/hook-categories.js';
import { AGENT_ERROR_FIELD } from '@shared/outbound-content.js';

import {
  BEFORE_AGENT_START_FAILED,
  matchContainerCommands,
  neutralEventSink,
  runAgentBeforeSettle,
  runBeforeAgentStart,
  runBeforeResultDelivery,
  runContainerCommand,
  type MatchedContainerCommand,
  type NeutralAgentEventType,
  type NeutralEventObserver,
} from '../shared/agent-hooks.js';
import {
  composeContainerExtensions,
  containerHookFailureSink,
  defineContainerExtension,
  runInputHandlers,
  type ContainerActiveProvider,
} from '../shared/container-extensions.js';
import { ContinuationState } from './continuation-state.js';
import { nextCorruptionStreak, CORRUPTION_STREAK_EXIT } from './corruption-streak.js';
import { currentTurnAnnotations, currentTurnForBatch } from './current-turn-batch.js';
import { touchHeartbeat, clearStaleProcessingAcks, clearContainerToolInFlight } from './db/connection.js';
import { getCurrentTurn, setCurrentTurn, setNoCurrentTurn } from './db/current-turn.js';
import {
  getPendingMessages,
  hasRetryableAck,
  isQuestionResponseRow,
  markProcessing,
  markCompleted,
  markCrashed,
  type MessageInRow,
} from './db/messages-in.js';
import {
  getMaxOutboundSeq,
  getVisibleChatOutboundSince,
  hasVisibleOutboundSince,
  writeMessageOut,
} from './db/messages-out.js';
import { isUpstreamCrashClassification, type UpstreamCrash } from '@shared/runtime-event-kinds.js';
import { setContinuation } from './db/session-state.js';
import {
  decideResultDelivery,
  decidePostLoopNotice,
  type ResultDeliverySnapshot,
  type PostLoopNoticeSnapshot,
} from './delivery-decision.js';
import { startOutcomeTracking, type TaskOutcomeEvent, type OutcomeTracker } from './diagnostic/outcome-tracker.js';
import { runWithTaskContext, type TaskContext } from './diagnostic/task-context.js';
import { ENABLED_FEATURE_CONTAINER_EXTENSIONS as enabledFeatures } from '../extensions/index.js';
import {
  formatMessages,
  extractRouting,
  categorizeMessage,
  stripInternalTags,
  userCommandText,
  type RoutingContext,
} from './formatter.js';
import type { NormalizedHarnessPolicy } from './harness-policy.js';
import { acknowledgeHostStopIfRequested } from './host-stop.js';
import {
  readCurrentTaskCancelRequest,
  acknowledgeHostTaskCancel,
  type HostTaskCancelRequest,
} from './host-task-cancel.js';
import { runLoopCommand } from './loop-commands.js';
import { logProviderEvent } from './provider-event-log.js';
import { TurnContext } from './turn-context.js';
import {
  previewToolObservers,
  removeStalePreviewState,
  startTurnPreview,
  type PreviewStateWriter,
} from './preview-state.js';
import {
  hasProviderClassification,
  ToolGuardStartupError,
  type AgentProvider,
  type AgentQuery,
  type ProviderErrorClassification,
  type ProviderEvent,
  type ProviderUsage,
} from '../shared/providers/types.js';
import { buildReplayNotice } from './replay-notice.js';
import { effectAnchorOf, sealInterruptedToolCalls, toolEffectObservers } from './effects-ledger.js';
import {
  deliverErrorResult,
  deliverGeneratedImage,
  deliverTurnFailureNotice,
  toolGuardStartupNotice,
  dispatchResultText,
} from './result-dispatch.js';
import { getRuntimeContext } from './runtime-context.js';
import { resolveSkillSearchPaths } from './skill-loader.js';
import { prepareRuntimeSwitchContext } from './runtime-switch-context.js';
import { restoreSkillSlashCommands, skillInstalledIn, skillRoots } from './skill-slash.js';
import { severityForSdkClassification, writeStructuredError } from './structured-events.js';
import {
  taskSuppressesResultText,
  needsDedicatedTurn,
  splitDeferredDedicatedTurn,
  followUpAdmission,
  type FollowUpTurnFlags,
} from './turn-admission.js';
import {
  runTurnStart,
  runTurnEnd,
  createTurnObserverContext,
  type TurnObserver,
  type TurnObserverContext,
  type TurnOutcome,
} from './turn-observers.js';
import { enqueueUsageRecord } from './usage-enqueue.js';
import { newId } from '@shared/ids.js';

export { currentTurnForBatch, deliverGeneratedImage };

const POLL_INTERVAL_MS = 1000;
const ACTIVE_POLL_INTERVAL_MS = 500;

export const IDLE_EXIT_MS = 28 * 60 * 1000;

export function shouldIdleExit(nowMs: number, lastActivityAtMs: number, idleExitMs: number): boolean {
  if (idleExitMs <= 0) return false;
  return nowMs - lastActivityAtMs > idleExitMs;
}

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

function generateId(): string {
  return newId('msg');
}

export interface PollLoopConfig {
  provider: AgentProvider;
  providerName: string;
  cwd: string;
  agentGroupId?: string;
  harnessPolicy?: NormalizedHarnessPolicy;
  systemContext?: {
    instructions?: string;
  };
  olderHistoryTools?: boolean;
  previewState?: boolean;
  stopSignal?: AbortSignal;
  idleExitMs?: number;
  exitProcess?: (code: number) => void;
  executionProfile?: 'review' | 'mcp-only';
}

function exitAfterCrashedAck(config: PollLoopConfig): void {
  if (config.exitProcess) config.exitProcess(0);
  else setTimeout(() => process.exit(0), 100);
}

const sessionStateObserver: TurnObserver = {
  name: 'setCurrentTurn',
  owner: 'session-state',
  onTurnStart: (ctx) => {
    setCurrentTurn(
      currentTurnForBatch(
        [...ctx.initialBatchMessages],
        ctx.sessionId,
        ctx.turnId ?? newId('turn'),
        new Date(ctx.turnStartTs).toISOString(),
        currentTurnAnnotations(ctx.annotations),
      ),
    );
  },
  onTurnEnd: (ctx) => {
    setNoCurrentTurn(ctx.sessionId);
  },
};

const usageLensObserver: TurnObserver = {
  name: 'enqueueUsageRecord',
  owner: 'usage-lens',
  onTurnEnd: (ctx, outcome) => {
    enqueueUsageRecord({
      outcome: outcome.kind,
      completed_at: new Date().toISOString(),
      turn_id: ctx.turnId,
      kind: ctx.initialBatchMessages[0]?.kind ?? null,
      channel: ctx.routing.channelType ?? null,
      usage: outcome.kind === 'completed' ? outcome.usage : null,
    });
  },
};

export const _testOnly_sessionStateObserver = sessionStateObserver;
export const _testOnly_usageLensObserver = usageLensObserver;

let activeProvider: ContainerActiveProvider | null = null;

const containerExtensions = composeContainerExtensions(
  [
    defineContainerExtension({
      id: 'session-state',
      owner: null,
      setup: (api) => api.registerTurnObserver(sessionStateObserver),
    }),
    ...enabledFeatures,
    defineContainerExtension({
      id: 'usage-lens',
      owner: null,
      setup: (api) => api.registerTurnObserver(usageLensObserver),
    }),
  ],
  undefined,
  { provider: () => activeProvider },
);

function registeredObservers(...ids: string[]): readonly TurnObserver[] {
  return ids.flatMap((id) => {
    const observers = containerExtensions.observers.get(id);
    if (!observers) throw new Error(`Missing container extension: ${id}`);
    return [...observers];
  });
}

const turnStartObservers: readonly TurnObserver[] = Object.freeze(
  [...containerExtensions.observers.values()].flatMap((observers) =>
    observers.filter((observer) => typeof observer.onTurnStart === 'function'),
  ),
);

const turnOutcomeObservers: readonly TurnObserver[] = Object.freeze(
  [...containerExtensions.observers.entries()]
    .filter(([id]) => id !== 'session-state')
    .flatMap(([, observers]) => observers.filter((observer) => typeof observer.onTurnEnd === 'function')),
);

export const _testOnly_turnOutcomeObservers = turnOutcomeObservers;

export async function runPollLoop(config: PollLoopConfig): Promise<void> {
  activeProvider = { name: config.providerName, provider: config.provider };
  const continuationState = new ContinuationState(config.providerName);
  continuationState.migrateLegacy();
  continuationState.refreshForSkillManifest();

  if (continuationState.current) {
    const rotateReason = config.provider.maybeRotateContinuation?.(continuationState.current, config.cwd);
    if (rotateReason) {
      log(`Rotating session — ${rotateReason}; starting fresh`);
      continuationState.clearForRotation();
    }
  }

  if (continuationState.current) {
    log(`Resuming agent session ${continuationState.current}`);
  }

  const skillPaths = resolveSkillSearchPaths(config.cwd);
  const presentSkillPaths: string[] = [];
  for (const p of skillPaths) {
    try {
      if (fs.existsSync(p)) presentSkillPaths.push(p);
    } catch {}
  }
  log(`Skill search paths: ${presentSkillPaths.length > 0 ? presentSkillPaths.join(', ') : '(none present)'}`);

  clearStaleProcessingAcks();
  sealInterruptedToolCalls();
  if (config.previewState) removeStalePreviewState(path.dirname(config.cwd));
  clearContainerToolInFlight();
  setNoCurrentTurn(getRuntimeContext().sessionId);

  let pollCount = 0;
  let isFirstPoll = true;
  let lastActivityAtMs = Date.now();
  while (true) {
    if (config.stopSignal?.aborted) return;
    if (acknowledgeHostStopIfRequested(path.dirname(config.cwd))) return;

    if (shouldIdleExit(Date.now(), lastActivityAtMs, config.idleExitMs ?? IDLE_EXIT_MS)) {
      log(
        `Idle ${Math.round((Date.now() - lastActivityAtMs) / 60000)}min with no activity — ` +
          `exiting to release host resources; host re-wakes on new work`,
      );
      setTimeout(() => process.exit(0), 100);
      return;
    }
    const rawMessages = getPendingMessages(isFirstPoll);
    isFirstPoll = false;
    const commandMatches = matchContainerCommands(containerExtensions.commands, rawMessages, userCommandText);
    const kept = new Set(await runInputHandlers(containerExtensions.input, commandMatches.rest, 'turn'));
    const matchedCommands = new Map(commandMatches.matched.map((entry) => [entry.message, entry]));
    let messages = rawMessages.filter(
      (m) => (matchedCommands.has(m) || kept.has(m)) && (m.kind !== 'system' || isQuestionResponseRow(m)),
    );
    pollCount++;

    if (pollCount % 30 === 0) {
      log(`Poll heartbeat (${pollCount} iterations, ${messages.length} pending)`);
    }

    if (messages.length === 0) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    if (!messages.some((m) => m.trigger === 1)) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    const { run: runNow, deferred: deferredTasks } = splitDeferredDedicatedTurn(messages);
    if (deferredTasks.length > 0) {
      messages = runNow;
      log(
        `Deferring ${deferredTasks.length} dedicated-turn silent task(s) to their own turn — running ${messages.length} other message(s) now`,
      );
    }

    const ids = messages.map((m) => m.id);
    if (acknowledgeHostStopIfRequested(path.dirname(config.cwd))) return;
    markProcessing(ids);
    lastActivityAtMs = Date.now();

    const routing = extractRouting(messages);

    const { normalMessages, commandIds } = await runBatchCommands(
      messages,
      matchedCommands,
      routing,
      continuationState,
      config,
    );

    if (commandIds.length > 0) {
      markCompleted(commandIds);
    }

    if (normalMessages.length === 0) {
      const remainingIds = ids.filter((id) => !commandIds.includes(id));
      if (remainingIds.length > 0) markCompleted(remainingIds);
      log(`All ${messages.length} message(s) were commands, skipping query`);
      continue;
    }

    const beforeStart = await runBeforeAgentStart(
      containerExtensions.beforeAgentStart,
      { batch: normalMessages, routing, agentGroupId: config.agentGroupId, cwd: config.cwd },
      containerHookFailureSink({ sessionId: getRuntimeContext().sessionId }),
    );
    if (beforeStart.decision === 'stop') {
      log(
        `Batch of ${normalMessages.length} message(s) ended before the turn by ${beforeStart.owner}: ${beforeStart.reason}`,
      );
      const stoppedIds = normalMessages.map((m) => m.id);
      if (beforeStart.reason === BEFORE_AGENT_START_FAILED) markCrashed(stoppedIds, null);
      else if (!hasRetryableAck(stoppedIds)) continue;
      exitAfterCrashedAck(config);
      return;
    }
    const keep = restoreSkillSlashCommands([...beforeStart.batch], skillInstalledIn(skillRoots(config.cwd)));
    const switchContext = prepareRuntimeSwitchContext({
      batch: keep,
      providerName: config.providerName,
      olderHistoryTools: config.olderHistoryTools === true,
    });

    const prompt = [
      buildReplayNotice(keep) + formatMessagesWithCommands(keep, config.provider.supportsNativeSlashCommands),
      ...(switchContext.block ? [switchContext.block] : []),
      ...beforeStart.context,
    ].join('\n\n');
    const suppressResultText = shouldSuppressResultText(keep);

    log(`Processing ${keep.length} message(s), kinds: ${[...new Set(keep.map((m) => m.kind))].join(',')}`);

    continuationState.refreshForSkillManifest();

    const turnId: string | null = keep.find((m) => m.turn_id)?.turn_id ?? null;
    const turnStartTs = Date.now();

    const keptIds = new Set(keep.map((m) => m.id));
    const processingIds = ids.filter((id) => keptIds.has(id));

    const turnObserverCtx = createTurnObserverContext({
      turnId,
      taskId: keep.find((message) => message.kind === 'task')?.id ?? null,
      sessionId: getRuntimeContext().sessionId,
      agentGroupId: config.agentGroupId,
      cwd: config.cwd,
      providerName: config.providerName,
      routing,
      initialBatchMessages: keep,
      prompt,
      turnStartTs,
      annotations: beforeStart.annotations,
    });
    await runTurnStart(turnStartObservers, turnObserverCtx);
    const turnFailureSink = containerHookFailureSink({
      turnId,
      taskId: turnObserverCtx.taskId,
      sessionId: turnObserverCtx.sessionId,
      agentGroupId: config.agentGroupId,
    });
    const turnToolNames: string[] = [];
    const preview = config.previewState
      ? startTurnPreview({ batch: keep, routing, turnId, dir: path.dirname(config.cwd), log })
      : null;
    const neutralObservers: (NeutralEventObserver & { owner: string; type: NeutralAgentEventType })[] = [
      {
        owner: 'diagnostics',
        name: 'turn-tool-names',
        type: 'tool_execution_end',
        handle: (event) => {
          if (event.type === 'tool_execution_end') turnToolNames.push(event.toolName);
        },
      },
      ...toolEffectObservers({ turnId, messageId: effectAnchorOf(keep) }),
      ...(preview ? previewToolObservers(preview) : []),
      ...containerExtensions.neutralObservers,
    ];

    let turnCompletedNormally = false;
    const turnCrash: { upstream: UpstreamCrash | null; terminalUpstream: UpstreamCrash | null } = {
      upstream: null,
      terminalUpstream: null,
    };
    let operatorCancellation: HostTaskCancelRequest | undefined;
    let finalOutcome: TurnOutcome = {
      kind: 'error',
      errorMessage: 'turn ended before an outcome was recorded',
      latencyMs: 0,
    };
    let abortActiveQuery: (() => void) | undefined;
    try {
      const query = config.provider.query({
        prompt,
        continuation: continuationState.current,
        cwd: config.cwd,
        systemContext: config.systemContext,
        neutralEvents: neutralEventSink(neutralObservers, turnFailureSink),
        turnId,
        ...(preview ? { textDeltas: true } : {}),
        ...(config.executionProfile ? { executionProfile: config.executionProfile } : {}),
      });
      abortActiveQuery = () => query.abort();
      if (config.stopSignal?.aborted) abortActiveQuery();
      else config.stopSignal?.addEventListener('abort', abortActiveQuery, { once: true });
      const result = await processQuery(
        query,
        routing,
        processingIds,
        keep,
        {
          agentGroupId: config.agentGroupId,
          cwd: config.cwd,
          suppressResultText,
          providerName: config.providerName,
          hookFailureSink: turnFailureSink,
          turnToolNames,
          preview,
          onProviderError: (classification, message, retryInFlight) => {
            if (!isUpstreamCrashClassification(classification)) return;
            turnCrash.upstream = { classification, message };
            if (!retryInFlight) turnCrash.terminalUpstream = { classification, message };
          },
        },
        turnObserverCtx,
      );
      turnCompletedNormally = !result.retryableTaskError;
      if (turnCompletedNormally) switchContext.commit();
      if (result.retryableTaskError) turnCrash.upstream = result.retryableTaskError;
      operatorCancellation = result.operatorCancellation;
      continuationState.adoptFromResult(result.continuation);

      finalOutcome = result.retryableTaskError
        ? { kind: 'error', errorMessage: result.retryableTaskError.message, latencyMs: Date.now() - turnStartTs }
        : {
            kind: 'completed',
            resultText: result.resultText ?? null,
            sdkEvents: result.sdkEvents,
            firstOutboundId: result.firstOutboundId ?? null,
            latencyMs: Date.now() - turnStartTs,
            usage: result.usage,
          };
      await runTurnEnd(turnOutcomeObservers, turnObserverCtx, finalOutcome);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log(`Query error: ${errMsg}`);

      const thrownClassification = hasProviderClassification(err) ? err.classification : 'unknown';
      if (isUpstreamCrashClassification(thrownClassification))
        turnCrash.upstream = { classification: thrownClassification, message: errMsg };
      const guardFailure = err instanceof ToolGuardStartupError ? err : null;
      writeStructuredError(
        guardFailure
          ? {
              severity: 'error',
              summary: 'Tool-call guard failed to start; the turn did not run',
              detail: {
                kind: 'agent.tool-guard-start-failed',
                provider: guardFailure.provider,
                attempts: guardFailure.attempts,
              },
            }
          : {
              severity: severityForSdkClassification(thrownClassification),
              summary: 'Agent SDK threw before yielding an error event',
              detail: {
                kind: 'agent.sdk-error',
                classification: thrownClassification,
                rawMessage: errMsg,
                provider: config.providerName,
              },
            },
      );

      if (!guardFailure && continuationState.current && config.provider.isSessionInvalid(err)) {
        log(`Stale session detected (${continuationState.current}) — clearing for next retry`);
        writeStructuredError({
          severity: severityForSdkClassification('context-overflow'),
          summary: 'Stale session continuation cleared',
          detail: {
            kind: 'agent.sdk-error',
            classification: 'context-overflow',
            rawMessage: errMsg,
            provider: config.providerName,
          },
        });
        continuationState.clearForSessionInvalid();
      }

      const failureText = guardFailure ? toolGuardStartupNotice(keep) : `Error: ${errMsg}`;
      if (failureText !== null) {
        writeMessageOut({
          id: generateId(),
          in_reply_to: routing.inReplyTo,
          kind: 'chat',
          platform_id: routing.platformId,
          channel_type: routing.channelType,
          thread_id: routing.threadId,
          content: JSON.stringify({ text: failureText, [AGENT_ERROR_FIELD]: true }),
        });
      }

      finalOutcome = {
        kind: 'error',
        errorMessage: errMsg,
        latencyMs: Date.now() - turnStartTs,
      };
      await runTurnEnd(turnOutcomeObservers, turnObserverCtx, finalOutcome);
    } finally {
      preview?.finish();
      await runTurnEnd(registeredObservers('session-state'), turnObserverCtx, finalOutcome);
      if (abortActiveQuery) config.stopSignal?.removeEventListener('abort', abortActiveQuery);
      lastActivityAtMs = Date.now();
    }

    if (turnCompletedNormally) {
      const settle = await runAgentBeforeSettle(
        containerExtensions.agentBeforeSettle,
        {
          batch: keep,
          outcome: 'success',
          resultText: finalOutcome.kind === 'completed' ? finalOutcome.resultText : null,
          cancelledTaskId: operatorCancellation?.taskId ?? null,
        },
        turnFailureSink,
      );
      const retryIds = settle.decision === 'retry' ? settle.messageIds : [];
      if (retryIds.length > 0) markCrashed([...retryIds], turnCrash.terminalUpstream);
      markCompleted(processingIds.filter((id) => !retryIds.includes(id)));
      if (operatorCancellation) acknowledgeHostTaskCancel(operatorCancellation, 'cancelled');
      if (settle.decision === 'retry') {
        log(`${settle.owner}: ${settle.reason} — marked ${retryIds.length} message(s) retryable (crashed)`);
        exitAfterCrashedAck(config);
        return;
      } else {
        log(`Completed ${ids.length} message(s)`);
      }
    } else {
      markCrashed(processingIds, turnCrash.upstream);
      log(
        `Turn crashed — marked ${processingIds.length} message(s) retryable (crashed)` +
          (turnCrash.upstream ? ` [upstream: ${turnCrash.upstream.classification}]` : ''),
      );
      exitAfterCrashedAck(config);
      return;
    }
  }
}

async function runBatchCommands(
  messages: MessageInRow[],
  matchedCommands: ReadonlyMap<MessageInRow, MatchedContainerCommand>,
  routing: RoutingContext,
  continuationState: ContinuationState,
  config: PollLoopConfig,
): Promise<{ normalMessages: MessageInRow[]; commandIds: string[] }> {
  const normalMessages: MessageInRow[] = [];
  const commandIds: string[] = [];
  for (const msg of messages) {
    if (await runLoopCommand(msg, routing, config, continuationState)) {
      commandIds.push(msg.id);
      continue;
    }
    const command = matchedCommands.get(msg);
    if (
      command &&
      (await runContainerCommand(
        command,
        {
          routing,
          continuation: {
            provider: config.providerName,
            current: continuationState.current,
            adopt: (value) => continuationState.adoptFromCommand(value),
          },
        },
        containerHookFailureSink({ sessionId: getRuntimeContext().sessionId }),
      ))
    ) {
      commandIds.push(msg.id);
      continue;
    }
    normalMessages.push(msg);
  }
  return { normalMessages, commandIds };
}

function formatMessagesWithCommands(messages: MessageInRow[], nativeSlashCommands: boolean): string {
  const parts: string[] = [];
  const normalBatch: MessageInRow[] = [];

  for (const msg of messages) {
    if (nativeSlashCommands && (msg.kind === 'chat' || msg.kind === 'chat-sdk')) {
      const cmdInfo = categorizeMessage(msg);
      if (cmdInfo.category === 'passthrough' || cmdInfo.category === 'admin') {
        if (normalBatch.length > 0) {
          parts.push(formatMessages(normalBatch));
          normalBatch.length = 0;
        }
        parts.push(cmdInfo.text);
        continue;
      }
    }
    normalBatch.push(msg);
  }

  if (normalBatch.length > 0) {
    parts.push(formatMessages(normalBatch));
  }

  return parts.join('\n\n');
}

function shouldSuppressResultText(messages: MessageInRow[]): boolean {
  return messages.length > 0 && messages.every((msg) => taskSuppressesResultText(msg));
}

export const _testOnly_shouldSuppressResultText = shouldSuppressResultText;

export const _testOnly_splitDeferredDedicatedTurn = splitDeferredDedicatedTurn;

interface QueryResult {
  operatorCancellation?: HostTaskCancelRequest;
  retryableTaskError?: UpstreamCrash;
  continuation?: string;
  resultText?: string | null;
  sdkEvents: Array<Record<string, unknown>>;
  firstOutboundId?: string | null;
  usage?: ProviderUsage | null;
}

async function processQuery(
  query: AgentQuery,
  routing: RoutingContext,
  initialBatchIds: string[],
  initialBatchMessages: MessageInRow[],
  options: {
    agentGroupId?: string;
    cwd?: string;
    suppressResultText?: boolean;
    providerName?: string;
    hookFailureSink?: HookFailureSink;
    turnToolNames?: readonly string[];
    preview?: PreviewStateWriter | null;
    onProviderError?: (classification: ProviderErrorClassification, message: string, retryInFlight: boolean) => void;
  },
  turnCtx: TurnObserverContext,
): Promise<QueryResult> {
  const owners = initialBatchMessages.filter((message) => message.trigger === 1);
  const taskOwner = owners.length === 1 && owners[0]?.kind === 'task' ? owners[0] : undefined;
  if (taskOwner) {
    return processQueryWithTracking(query, routing, initialBatchIds, initialBatchMessages, options, taskOwner, turnCtx);
  }
  return processQueryInner(query, routing, initialBatchIds, initialBatchMessages, options);
}

async function processQueryWithTracking(
  query: AgentQuery,
  routing: RoutingContext,
  initialBatchIds: string[],
  initialBatchMessages: MessageInRow[],
  options: {
    agentGroupId?: string;
    cwd?: string;
    suppressResultText?: boolean;
    providerName?: string;
    hookFailureSink?: HookFailureSink;
    turnToolNames?: readonly string[];
    preview?: PreviewStateWriter | null;
    onProviderError?: (classification: ProviderErrorClassification, message: string, retryInFlight: boolean) => void;
  },
  taskMsg: MessageInRow,
  turnCtx: TurnObserverContext,
): Promise<QueryResult> {
  const { sessionId, agentGroupId } = getRuntimeContext();
  const taskId = taskMsg.id;
  const seriesId = taskMsg.series_id;
  const resolvedAgentGroupId = options.agentGroupId ?? agentGroupId;

  let tracker: OutcomeTracker | null = null;
  let cancelledByOperator = false;
  let outcomeStatus: 'completed' | 'failed' | 'cancelled' | 'unknown' = 'failed';
  const outcomeTrackerObserver: TurnObserver = {
    name: 'OutcomeTracker',
    owner: 'diagnostics',
    onTurnStart: async () => {
      tracker = await startOutcomeTracking({
        taskId,
        seriesId,
        sessionId,
        agentGroupId: resolvedAgentGroupId,
        workspaceRoot: options.cwd ?? '/workspace/agent',
        ignorePaths: ['node_modules', '.claude-shared', '.claude-fragments'],
        emit: (e: TaskOutcomeEvent) => {
          writeStructuredError({
            severity: e.empty && !cancelledByOperator ? 'warn' : 'info',
            summary: cancelledByOperator
              ? 'Task cancelled by operator'
              : e.empty
                ? `${e.seriesId ?? 'task'} produced no artifacts`
                : `${e.artifacts.length} artifact(s) for ${e.seriesId ?? 'task'}`,
            taskId: e.taskId,
            detail: {
              kind: 'task.outcome',
              seriesId: e.seriesId,
              artifacts: e.artifacts,
              empty: e.empty,
              durationMs: e.durationMs,
              outcomeStatus,
            },
          });
        },
      });
    },
    onTurnEnd: async () => {
      if (!tracker) return;
      for (const tool of options.turnToolNames ?? []) {
        if (tool.startsWith('mcp__')) tracker.recordMcpToolCall(tool);
      }
      await tracker.finalize();
    },
  };

  await runTurnStart([outcomeTrackerObserver], turnCtx);

  const ctx: TaskContext = { taskId, seriesId, sessionId, tracker };

  try {
    const result = await runWithTaskContext(ctx, () =>
      processQueryInner(query, routing, initialBatchIds, initialBatchMessages, options),
    );
    cancelledByOperator = Boolean(result.operatorCancellation);
    const lastResult = result.sdkEvents.filter((event) => event.type === 'result').at(-1);
    if (cancelledByOperator) outcomeStatus = 'cancelled';
    else if (result.retryableTaskError || lastResult?.isError === true) outcomeStatus = 'failed';
    else if (lastResult) outcomeStatus = 'completed';
    else outcomeStatus = result.sdkEvents.some((event) => event.type === 'error') ? 'failed' : 'unknown';
    return result;
  } finally {
    await runTurnEnd([outcomeTrackerObserver], turnCtx, {
      kind: 'error',
      errorMessage: 'unused placeholder — outcomeTrackerObserver.onTurnEnd ignores this argument',
      latencyMs: 0,
    });
  }
}

async function processQueryInner(
  query: AgentQuery,
  routing: RoutingContext,
  _initialBatchIds: string[],
  initialBatchMessages: MessageInRow[],
  options: {
    agentGroupId?: string;
    cwd?: string;
    suppressResultText?: boolean;
    providerName?: string;
    hookFailureSink?: HookFailureSink;
    turnToolNames?: readonly string[];
    preview?: PreviewStateWriter | null;
    onProviderError?: (classification: ProviderErrorClassification, message: string, retryInFlight: boolean) => void;
  },
): Promise<QueryResult> {
  let queryContinuation: string | undefined;
  let operatorCancellation: HostTaskCancelRequest | undefined;
  let done = false;
  const collectedSdkEvents: Array<Record<string, unknown>> = [];
  let resultText: string | null = null;
  let retryableTaskError: UpstreamCrash | undefined;
  let turnUsage: ProviderUsage | null = null;
  let sdkErrorStreak = 0;

  const turnContext = new TurnContext(routing, initialBatchMessages, getMaxOutboundSeq());

  const turnIsDedicated = initialBatchMessages.some((m) => needsDedicatedTurn(m));
  const wakeOwners = initialBatchMessages.filter((message) => message.trigger === 1);
  const turnIsTaskOwned = wakeOwners.length === 1 && wakeOwners[0]?.kind === 'task';

  let pollInFlight = false;
  let endedForCommand = false;
  let corruptionStreak = 0;
  const pollHandle = setInterval(() => {
    if (done || pollInFlight || operatorCancellation) return;
    const turn = getCurrentTurn();
    const cancellation = turn && readCurrentTaskCancelRequest(path.dirname(options.cwd ?? '/workspace/agent'), turn);
    if (cancellation) {
      operatorCancellation = cancellation;
      query.abort();
      return;
    }
    if (endedForCommand) return;
    pollInFlight = true;

    void (async () => {
      const runFollowUpPollTick = async (): Promise<void> => {
        const polled = getPendingMessages();

        const pending = await runInputHandlers(containerExtensions.input, polled, 'follow-up');

        const turnFlags: FollowUpTurnFlags = {
          turnIsDedicated,
          turnIsTaskOwned,
          pipelineKinds: containerExtensions.pipelineKinds,
        };
        const admission = followUpAdmission(pending, turnFlags);
        if (admission.action === 'defer') {
          switch (admission.reason) {
            case 'task-arrived':
              log('Task arrived during an active turn — ending stream so it gets its own turn');
              break;
            case 'dedicated-turn':
              log('Message(s) arrived during a dedicated silent-task turn — ending stream so they get their own turn');
              break;
            case 'task-owned-turn':
              log('Message(s) arrived during a task-owned turn — ending stream so they get their own turn');
              break;
            case 'slash-command':
              log('Pending slash command — ending stream so outer loop can process');
              break;
            case 'fresh-turn':
              log('Message(s) arrived during an active turn — ending stream so a fresh turn can consume them durably');
              break;
          }
          endedForCommand = true;
          query.end();
          return;
        }
      };

      try {
        await runFollowUpPollTick();
        corruptionStreak = nextCorruptionStreak(corruptionStreak, { kind: 'tick-completed' });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log(`Follow-up poll error: ${errMsg}`);

        corruptionStreak = nextCorruptionStreak(corruptionStreak, { kind: 'tick-threw', message: errMsg });
        if (corruptionStreak >= CORRUPTION_STREAK_EXIT) {
          log(
            `Follow-up poll: ${corruptionStreak} consecutive '${errMsg}' errors — ` +
              `inbound.db page cache is poisoned. Exiting so host respawns with a fresh mount.`,
          );
          done = true;
          clearInterval(pollHandle);
          setTimeout(() => process.exit(75), 100);
        }
      } finally {
        pollInFlight = false;
      }
    })();
  }, ACTIVE_POLL_INTERVAL_MS);

  try {
    for await (const event of query.events) {
      if (operatorCancellation) continue;
      if (event.type === 'text-delta') {
        options.preview?.textDelta(event.text, event.restart === true);
        continue;
      }
      if (event.type === 'error') sdkErrorStreak += 1;
      logProviderEvent(event, options.providerName, sdkErrorStreak);
      touchHeartbeat();

      if (event.type === 'error') {
        turnContext.setLastErrorEvent(event);
        options.onProviderError?.(event.classification ?? 'unknown', event.message, event.retryInFlight === true);
      }

      if (event.type !== 'activity') {
        collectedSdkEvents.push(event as unknown as Record<string, unknown>);
      }

      if (event.type === 'init') {
        queryContinuation = event.continuation;
        setContinuation(options.providerName ?? 'claude', event.continuation);
      } else if (event.type === 'generated-image') {
        const writtenId = deliverGeneratedImage(event, routing);
        turnContext.setFirstOutboundIdIfUnset(writtenId);
      } else if (event.type === 'result') {
        resultText = event.text ?? null;
        if (event.usage) turnUsage = event.usage;

        const lastError = turnContext.lastErrorEvent;
        if (
          event.isError &&
          turnIsTaskOwned &&
          lastError &&
          !lastError.retryInFlight &&
          isUpstreamCrashClassification(lastError.classification)
        ) {
          retryableTaskError = { classification: lastError.classification, message: lastError.message };
        }
        const suppressNow = shouldSuppressResultText(turnContext.contributors);

        let visibleRowsFirstId: string | null = null;
        let extensionSuppression: { owner: string; reason: string } | null = null;
        let duplicateOutboundId: string | null = null;
        if (event.text && !suppressNow && !event.isError) {
          const deliverable = stripInternalTags(event.text).trim();
          const visibleRows = deliverable ? getVisibleChatOutboundSince(turnContext.outboundSeqAtTurnStart) : [];
          visibleRowsFirstId = visibleRows[0]?.id ?? null;
          const hooked = await runBeforeResultDelivery(
            containerExtensions.beforeResultDelivery,
            { batch: turnContext.contributors, text: event.text, visibleOutbound: visibleRows },
            options.hookFailureSink ?? containerHookFailureSink(),
          );
          if (hooked.decision === 'suppress') {
            extensionSuppression = { owner: hooked.owner, reason: hooked.reason };
          } else {
            duplicateOutboundId = visibleRows.find((r) => r.text.trim() === deliverable)?.id ?? null;
          }
        }

        const snapshot: ResultDeliverySnapshot = {
          suppressNow,
          hasFirstOutboundId: Boolean(turnContext.firstOutboundId),
          hasVisibleOutboundSinceTurnStart: hasVisibleOutboundSince(turnContext.outboundSeqAtTurnStart),
          lastErrorMessage: turnContext.lastErrorEvent?.message ?? null,
          visibleRowsFirstId,
          extensionSuppression,
          duplicateOutboundId,
        };

        const decision = decideResultDelivery(snapshot, event);
        switch (decision.kind) {
          case 'deliver-error-verbatim': {
            const writtenId = deliverErrorResult(decision.text, turnContext.routing);
            turnContext.setFirstOutboundIdIfUnset(writtenId);
            turnContext.markFailureNoticeSent();
            log(`Error result with no <message> envelope — delivered to channel`);
            break;
          }
          case 'suppress-by-extension': {
            turnContext.setFirstOutboundIdIfUnset(decision.firstOutboundId);
            log(`Final text suppressed by ${decision.owner}: ${decision.reason}`);
            break;
          }
          case 'dedupe-outbound': {
            turnContext.setFirstOutboundIdIfUnset(decision.firstOutboundId);
            log(
              `Final-result restatement already sent via send_message this turn — suppressing duplicate (row ${decision.firstOutboundId})`,
            );
            break;
          }
          case 'dispatch': {
            const writtenId = dispatchResultText(decision.text, turnContext.routing);
            turnContext.setFirstOutboundIdIfUnset(writtenId);
            break;
          }
          case 'silent':
            log(`Suppressed final text for task-marked silent result: ${decision.text.slice(0, 200)}`);
            break;
          case 'empty-turn-notice':
            deliverTurnFailureNotice(turnContext.routing, decision.detail);
            turnContext.markFailureNoticeSent();
            log(`Empty result on interactive turn — surfaced failure notice to channel`);
            break;
          case 'none':
            break;
        }
        break;
      }
    }
  } catch (error) {
    if (!operatorCancellation) throw error;
  } finally {
    done = true;
    clearInterval(pollHandle);
    try {
      query.end?.();
    } catch {}
  }

  const postLoopSnapshot: PostLoopNoticeSnapshot = {
    suppressNow: Boolean(operatorCancellation) || shouldSuppressResultText(turnContext.contributors),
    hasFirstOutboundId: Boolean(turnContext.firstOutboundId),
    hasVisibleOutboundSinceTurnStart: hasVisibleOutboundSince(turnContext.outboundSeqAtTurnStart),
    lastErrorMessage: turnContext.lastErrorEvent?.message ?? null,
    failureNoticeSent: turnContext.failureNoticeSent,
  };
  const postLoopDecision = decidePostLoopNotice(postLoopSnapshot);
  if (postLoopDecision.kind === 'empty-turn-notice') {
    deliverTurnFailureNotice(turnContext.routing, postLoopDecision.detail);
    log(`Turn ended on a provider error with no reply — surfaced failure notice to channel`);
  }

  return {
    operatorCancellation,
    retryableTaskError,
    continuation: queryContinuation,
    resultText,
    sdkEvents: collectedSdkEvents,
    firstOutboundId: turnContext.firstOutboundId,
    usage: turnUsage,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
