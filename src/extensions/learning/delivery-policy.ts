import { notifyCourseChanged } from './course-events.js';
import type {
  DeliveryPolicy,
  DeliveryPolicyCompletionInput,
  DeliveryPolicyMessage,
  DeliveryPolicySession,
  DeliveryPolicyStageInput,
  DeliveryPolicyStageResult,
} from '../../shared/contracts/delivery-policy.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { loadLearningDomainAdapter } from './adapter.js';
import { getEffectiveLearningAdapter, getLearningCourseRevisionByOperation } from './course.js';
import {
  getLearningDelivery,
  markLearningDeliveryStateCommitted,
  markLearningDeliveryStateRejected,
  markLearningDeliveryVisible,
  reserveLearningDelivery,
  type LearningDeliveryLedgerRow,
} from './delivery-ledger.js';
import { LearningPreconditionError, learningPreconditionEvidence } from './errors.js';
import { prepareLearningHandoffIfEligible, updateLearningHandoffPlatformMessage } from './handoff.js';
import {
  LEARNING_COMMAND_KIND,
  LearningCourseStartWakeError,
  assertLearningActor,
  dispatchLearningCommand,
  isLearningContentType,
  isSupersededTurn,
  learningActorOf,
  learningNotify,
  noteCancelledLearningDelivery,
} from './index.js';
import { learningHost } from './host-context.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { log } from '../../shared/log.js';
import {
  checkLearningActivityLead,
  learningCourseKey,
  prepareLearningActivity,
  releaseUndeliveredLearningActivity,
  prepareLearningFeedbackCompletion,
  prepareLearningStateCompletion,
  updateLearningActivityPlatformMessage,
  updateLearningState,
  type PreparedLearningFeedbackCompletion,
  type PreparedLearningStateCompletion,
} from './store.js';
import type { LearningDomainAdapter, PreparedLearningHandoff } from './types.js';

export const STALE_RUNTIME_LEARNING_SUPPRESSION_ID = 'suppressed:stale-runtime-learning';

function inboundTurn(session: DeliveryPolicySession, messageId: string | null) {
  if (!messageId) return null;
  return learningHost.get().query.inboundTurn(session.agent_group_id, session.id, messageId);
}

interface LearningPreflightRuntimeEvent {
  severity: 'warn';
  summary: string;
  agentGroupId: string;
  sessionId: string;
  detail: {
    kind: 'learning.preflight-rejected';
    messageId: string;
    contentType: string;
    courseKey: string;
    reason: string;
    errorMessage: string;
    preconditionObserved?: string | number;
    preconditionRequired?: string | number;
    stack?: string;
  };
}

export interface LearningDeliveryPolicyDependencies {
  recordRuntimeEvent(input: LearningPreflightRuntimeEvent): unknown;
}

interface AuthenticatedLearningMutation {
  adapter: LearningDomainAdapter;
  actorUserId: string;
  route: { platformId: string | null; channelType: string | null; threadId: string | null };
}

interface LearningDeliveryTrigger {
  adapter: LearningDomainAdapter;
  actorUserId: string | null;
  superseded: boolean;
  autoTriggered: boolean;
}

type SkipReason = 'command' | 'stale' | 'feedback-completed' | 'turn-visible';

interface LearningDeliveryPolicyState {
  learning: AuthenticatedLearningMutation | null;
  trigger: LearningDeliveryTrigger | null;
  preparedFeedback: PreparedLearningFeedbackCompletion | null;
  preparedTurn: PreparedLearningStateCompletion | null;
  turnLedger: LearningDeliveryLedgerRow | null;
  preparedHandoff: PreparedLearningHandoff | null;
  handoffLearning: { adapter: LearningDomainAdapter; actorUserId: string; autoTriggered: boolean } | null;
  skipReason: SkipReason | null;
  claimed: boolean;
}

function initialState(): LearningDeliveryPolicyState {
  return {
    learning: null,
    trigger: null,
    preparedFeedback: null,
    preparedTurn: null,
    turnLedger: null,
    preparedHandoff: null,
    handoffLearning: null,
    skipReason: null,
    claimed: false,
  };
}

function stateOf(value: unknown): LearningDeliveryPolicyState {
  return (value as LearningDeliveryPolicyState | undefined) ?? initialState();
}

function asSession(session: DeliveryPolicySession): DeliveryPolicySession {
  return session;
}

async function authenticateLearningMutation(
  message: Pick<DeliveryPolicyMessage, 'in_reply_to'>,
  session: DeliveryPolicySession,
): Promise<AuthenticatedLearningMutation> {
  const group = getAgentGroup(session.agent_group_id);
  if (!group) throw new Error(`learning mutation agent group not found: ${session.agent_group_id}`);
  const baseAdapter = loadLearningDomainAdapter(group);
  if (!baseAdapter) throw new Error(`learning runtime is not enabled for ${group.id}`);
  const turn = inboundTurn(session, message.in_reply_to);
  const authenticated = {
    actorUserId: learningActorOf(turn),
    route: turn?.route ?? { platformId: null, channelType: null, threadId: null },
  };
  const courseKey = learningCourseKey(session);
  assertLearningActor(baseAdapter, authenticated.actorUserId, { courseKey });
  const learnerKey = baseAdapter.learner_key ?? 'owner';
  return {
    adapter: getEffectiveLearningAdapter(courseKey, learnerKey, baseAdapter),
    actorUserId: authenticated.actorUserId,
    route: authenticated.route,
  };
}

function learningPreflightRejection(
  err: unknown,
  message: DeliveryPolicyMessage,
  contentType: string,
  session: DeliveryPolicySession,
  recordEvent: LearningDeliveryPolicyDependencies['recordRuntimeEvent'],
): PermanentDeliveryError {
  const typed = err instanceof LearningPreconditionError ? err : null;
  const errorMessage = err instanceof Error ? err.message : String(err);
  const reason = typed?.reason ?? 'learning-preflight-unexpected';
  const throwSite = typed?.throwSite ?? 'src/extensions/learning/delivery-policy.ts:learningPreflightRejection';
  const courseKey = learningCourseKey(session);
  const evidence: Record<string, string | number> = typed ? learningPreconditionEvidence(typed) : {};
  evidence.operationType ??= contentType;
  evidence.courseKey ??= courseKey;
  evidence.operationId = message.id;
  recordEvent({
    severity: 'warn',
    summary: `Learning preflight rejected (${reason})`,
    agentGroupId: session.agent_group_id,
    sessionId: session.id,
    detail: {
      kind: 'learning.preflight-rejected',
      messageId: message.id,
      contentType,
      courseKey,
      reason,
      errorMessage: errorMessage.slice(0, 300),
      preconditionObserved: evidence.preconditionObserved,
      preconditionRequired: evidence.preconditionRequired,
      ...(typed ? {} : { stack: err instanceof Error ? (err.stack ?? '').slice(0, 2000) : undefined }),
    },
  });
  return new PermanentDeliveryError(`${contentType} rejected before delivery: ${errorMessage}`, {
    reason,
    throwSite,
    errorClass: err instanceof Error ? err.name : 'ValidationError',
    evidence,
  });
}

function runLearningPreflight<T>(
  message: DeliveryPolicyMessage,
  contentType: string,
  session: DeliveryPolicySession,
  recordEvent: LearningDeliveryPolicyDependencies['recordRuntimeEvent'],
  fn: () => T,
): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error && err.name === 'SqliteError') throw err;
    if (err instanceof PermanentDeliveryError) throw err;
    throw learningPreflightRejection(err, message, contentType, session, recordEvent);
  }
}

function recoverDeliveredLearningMutation(
  ledger: LearningDeliveryLedgerRow,
  session: DeliveryPolicySession,
): Pick<AuthenticatedLearningMutation, 'adapter' | 'actorUserId'> {
  const group = getAgentGroup(session.agent_group_id);
  if (!group) throw new Error(`learning mutation agent group not found: ${session.agent_group_id}`);
  const baseAdapter = loadLearningDomainAdapter(group);
  if (!baseAdapter) throw new Error(`learning runtime is not enabled for ${group.id}`);
  const actorUserId = ledger.actor_user_id;
  const courseKey = learningCourseKey(session);
  assertLearningActor(baseAdapter, actorUserId, { courseKey });
  const learnerKey = baseAdapter.learner_key ?? 'owner';
  return { adapter: getEffectiveLearningAdapter(courseKey, learnerKey, baseAdapter), actorUserId };
}

async function resolveLearningDeliveryTrigger(
  message: Pick<DeliveryPolicyMessage, 'in_reply_to'>,
  session: DeliveryPolicySession,
): Promise<LearningDeliveryTrigger | null> {
  const group = getAgentGroup(session.agent_group_id);
  if (!group) return null;
  const baseAdapter = loadLearningDomainAdapter(group);
  if (!baseAdapter || !message.in_reply_to) return null;
  const courseKey = learningCourseKey(session);
  const learnerKey = baseAdapter.learner_key ?? 'owner';
  const adapter = getEffectiveLearningAdapter(courseKey, learnerKey, baseAdapter);
  const turn = inboundTurn(session, message.in_reply_to);
  let autoTriggered = false;
  if (turn) {
    try {
      const trigger = JSON.parse(turn.content) as Record<string, unknown>;
      autoTriggered = trigger.type === 'learning_auto_advance' || trigger.auto_advance === true;
    } catch {}
  }
  return {
    adapter,
    actorUserId: learningActorOf(turn),
    superseded: isSupersededTurn(turn),
    autoTriggered,
  };
}

function isLearningActivityLead(content: Record<string, unknown>): boolean {
  return (
    content.type === undefined &&
    typeof content.learning_activity_lead === 'object' &&
    content.learning_activity_lead !== null &&
    !Array.isArray(content.learning_activity_lead)
  );
}

function isLearningHandoffContent(content: Record<string, unknown>): boolean {
  if (content.operation || content.type === 'ask_question' || content.type === 'learning_activity') return false;
  if (isLearningActivityLead(content)) return false;
  return (
    content.type === 'learning_feedback' || typeof content.text === 'string' || typeof content.markdown === 'string'
  );
}

export function shouldSuppressStaleLearningReply(
  trigger: LearningDeliveryTrigger | null,
  content: Record<string, unknown>,
): boolean {
  if (!trigger || !trigger.superseded) return false;
  if (content.host_command_reply === true) return false;
  if (
    content.type === 'learning_activity' ||
    content.type === 'learning_feedback' ||
    content.type === 'learning_turn'
  ) {
    return false;
  }
  if (trigger.autoTriggered) return true;
  return trigger.adapter.course_plan_mode === 'runtime' && isLearningHandoffContent(content);
}

async function resumeAppliedLearningCourseStart(
  message: DeliveryPolicyMessage,
  session: DeliveryPolicySession,
): Promise<boolean> {
  const content = message.content;
  if (content.type !== 'update_learning_course') return false;
  const update =
    content.update && typeof content.update === 'object' && !Array.isArray(content.update)
      ? (content.update as Record<string, unknown>)
      : null;
  if (update?.action !== 'start') return false;
  const group = getAgentGroup(session.agent_group_id);
  if (!group) return false;
  const adapter = loadLearningDomainAdapter(group);
  if (!adapter || adapter.course_plan_mode !== 'runtime') return false;
  const courseKey = learningCourseKey(session);
  const learnerKey = adapter.learner_key ?? 'owner';
  const revision = getLearningCourseRevisionByOperation(message.id);
  if (
    !revision ||
    revision.action !== 'start' ||
    revision.course_key !== courseKey ||
    revision.learner_key !== learnerKey ||
    !revision.actor_user_id
  ) {
    return false;
  }
  const syntheticId = `learning-course-start:${message.id}`;
  const recovered = ((): { pending: boolean } | null => {
    const row = inboundTurn(session, syntheticId);
    if (!row) return null;
    try {
      const trusted = JSON.parse(row.content) as Record<string, unknown>;
      if (
        trusted.type !== 'learning_course_start' ||
        trusted.course_key !== courseKey ||
        trusted.course_version !== revision.course_version ||
        trusted.senderId !== revision.actor_user_id
      ) {
        return null;
      }
      return { pending: row.status === 'pending' };
    } catch {
      return null;
    }
  })();
  if (!recovered) return false;
  if (recovered.pending) {
    try {
      await learningHost.get().agent.wake(session.agent_group_id, session.id, syntheticId);
    } catch (err) {
      throw new LearningCourseStartWakeError(err);
    }
  }
  return true;
}

async function deliverLearningCommand(message: DeliveryPolicyMessage, session: DeliveryPolicySession): Promise<void> {
  try {
    if (await resumeAppliedLearningCourseStart(message, session)) return;
    const learning = await authenticateLearningMutation(message, session);
    await dispatchLearningCommand(message.content, session.id, learning.actorUserId, {
      operationId: message.id,
      ...learning.route,
    });
  } catch (err) {
    if (err instanceof LearningCourseStartWakeError) throw err;
    if (err instanceof PermanentDeliveryError || (err instanceof Error && err.name === 'SqliteError')) throw err;
    const typed = err instanceof LearningPreconditionError ? err : null;
    const evidence: Record<string, string | number> = {
      ...(typed ? learningPreconditionEvidence(typed) : {}),
      operationId: message.id,
      operationType: String(message.content.type),
      courseKey: learningCourseKey(session),
    };
    throw new PermanentDeliveryError(`learning command rejected: ${err instanceof Error ? err.message : String(err)}`, {
      reason: 'learning-command-rejected',
      throwSite: 'src/extensions/learning/delivery-policy.ts:deliverLearningCommand',
      errorClass: err instanceof Error ? err.name : 'ValidationError',
      evidence,
    });
  }
}

function completeLearningFeedback(
  prepared: PreparedLearningFeedbackCompletion,
  args: { session: DeliveryPolicySession; adapter: LearningDomainAdapter; actorUserId: string; messageOutId: string },
): void {
  if (prepared.status === 'completed') return;
  updateLearningState({
    session: args.session,
    adapter: args.adapter,
    update: prepared.update,
    actorUserId: args.actorUserId,
    operationId: args.messageOutId,
  });
}

function completeLearningTurn(
  prepared: PreparedLearningStateCompletion,
  args: { session: DeliveryPolicySession; adapter: LearningDomainAdapter; actorUserId: string; messageOutId: string },
): 'committed' | 'rejected' {
  if (prepared.status === 'completed') {
    markLearningDeliveryStateCommitted(args.messageOutId);
    return 'committed';
  }
  try {
    updateLearningState({
      session: args.session,
      adapter: args.adapter,
      update: prepared.update,
      actorUserId: args.actorUserId,
      operationId: args.messageOutId,
    });
    markLearningDeliveryStateCommitted(args.messageOutId);
    return 'committed';
  } catch (err) {
    if (err instanceof Error && err.name === 'SqliteError') throw err;
    const reason = err instanceof Error ? err.message : String(err);
    markLearningDeliveryStateRejected(args.messageOutId, reason);
    log.error('Visible learning reply delivered but state transition rejected', {
      messageId: args.messageOutId,
      sessionId: args.session.id,
      agentGroupId: args.session.agent_group_id,
      errorMessage: reason,
    });
    return 'rejected';
  }
}

async function scheduleLearningAutoAdvance(args: {
  session: DeliveryPolicySession;
  message: DeliveryPolicyMessage;
  handoff: PreparedLearningHandoff;
  actorUserId: string;
}): Promise<void> {
  if (!args.handoff.scheduleAuto) return;
  await learningNotify()(
    args.session.agent_group_id,
    args.session.id,
    {
      id: `lauto-${args.handoff.handoffId}`,
      kind: 'chat',
      route: {
        platformId: args.message.platform_id,
        channelType: args.message.channel_type,
        threadId: args.message.thread_id,
      },
      content: JSON.stringify({
        type: 'learning_auto_advance',
        sender: 'Learning auto-advance',
        senderId: args.actorUserId,
        auto_advance: true,
        handoff_id: args.handoff.handoffId,
        text: [
          '[LEARNING AUTO ADVANCE]',
          `Handoff: ${args.handoff.handoffId}`,
          'Teach exactly one substantive next main-path micro-lesson now.',
          'Do not ask a quiz or create a learning activity. End after one learner-visible reply; the host owns the remaining bounded schedule.',
        ].join('\n'),
      }),
      authenticatedActorUserId: args.actorUserId,
    },
    { processAfter: new Date(Date.now() + 20_000).toISOString() },
  );
}

function continueResult(
  input: DeliveryPolicyStageInput,
  state: LearningDeliveryPolicyState,
  presentation?: { textSplitting: 'default' | 'disabled' | 'enabled-with-final-controls' },
): DeliveryPolicyStageResult {
  return { decision: 'continue', message: input.message, state, ...(presentation ? { presentation } : {}) };
}

async function afterContentParsed(
  input: DeliveryPolicyStageInput,
  recordEvent: LearningDeliveryPolicyDependencies['recordRuntimeEvent'],
): Promise<DeliveryPolicyStageResult> {
  const session = asSession(input.session);
  const message = input.message;
  const content = message.content;
  const state = stateOf(input.state);

  if (message.kind === LEARNING_COMMAND_KIND) {
    await deliverLearningCommand(message, session);
    state.claimed = true;
    state.skipReason = 'command';
    return {
      decision: 'skip',
      message,
      state,
      platformMessageId: null,
      visible: false,
      capture: 'bypass',
    };
  }

  const existingTurn = content.type === 'learning_turn' ? getLearningDelivery(message.id) : null;
  state.turnLedger = existingTurn;
  if (
    content.type === 'learning_activity' ||
    content.type === 'learning_feedback' ||
    content.type === 'learning_turn' ||
    isLearningActivityLead(content)
  ) {
    const recovered =
      existingTurn?.visible_status === 'delivered'
        ? recoverDeliveredLearningMutation(existingTurn, session)
        : await authenticateLearningMutation(message, session);
    state.learning = { ...recovered, route: { platformId: null, channelType: null, threadId: null } };
    state.claimed = true;
  }

  if (content.type === 'learning_feedback' && state.learning) {
    state.preparedFeedback = runLearningPreflight(message, 'learning_feedback', session, recordEvent, () =>
      prepareLearningFeedbackCompletion({
        session,
        adapter: state.learning!.adapter,
        messageOutId: message.id,
        rawFeedback: content.learning_feedback,
      }),
    );
    if (state.preparedFeedback.status === 'completed') {
      state.skipReason = 'feedback-completed';
      return {
        decision: 'skip',
        message,
        state,
        platformMessageId: null,
        visible: false,
        capture: 'use',
      };
    }
  }

  if (content.type === 'learning_turn' && state.learning) {
    if (!state.turnLedger || state.turnLedger.state_status === 'pending') {
      try {
        const prepared = prepareLearningStateCompletion({
          session,
          adapter: state.learning.adapter,
          messageOutId: message.id,
          rawUpdate: (content.learning_turn as Record<string, unknown> | undefined)?.state_update,
        });
        state.turnLedger = reserveLearningDelivery({
          operationId: message.id,
          courseKey: learningCourseKey(session),
          learnerKey: state.learning.adapter.learner_key ?? 'owner',
          actorUserId: state.learning.actorUserId,
          sessionId: session.id,
          inReplyTo: message.in_reply_to,
          update: prepared.update,
        });
        state.preparedTurn = prepared;
      } catch (err) {
        if (err instanceof Error && err.name === 'SqliteError') throw err;
        if (state.turnLedger?.visible_status === 'delivered') {
          markLearningDeliveryStateRejected(message.id, err instanceof Error ? err.message : String(err));
          state.turnLedger = getLearningDelivery(message.id);
          state.preparedTurn = null;
        } else {
          throw learningPreflightRejection(err, message, 'learning_turn', session, recordEvent);
        }
      }
    }
    if (state.turnLedger?.visible_status === 'delivered') {
      if (state.turnLedger.state_status === 'pending' && state.preparedTurn) {
        completeLearningTurn(state.preparedTurn, {
          session,
          adapter: state.learning.adapter,
          actorUserId: state.learning.actorUserId,
          messageOutId: message.id,
        });
        state.turnLedger = getLearningDelivery(message.id);
      }
      state.skipReason = 'turn-visible';
      return {
        decision: 'skip',
        message,
        state,
        platformMessageId: state.turnLedger?.platform_message_id ?? null,
        visible: true,
        capture: 'use',
      };
    }
  }

  state.trigger = await resolveLearningDeliveryTrigger(message, session);
  if (shouldSuppressStaleLearningReply(state.trigger, content)) {
    state.claimed = true;
    state.skipReason = 'stale';
    log.info('Suppressed stale learning reply', {
      messageId: message.id,
      sessionId: session.id,
      agentGroupId: session.agent_group_id,
      runtimePlanned: state.trigger?.adapter.course_plan_mode === 'runtime',
    });
    return {
      decision: 'skip',
      message,
      state,
      platformMessageId: STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
      visible: false,
      capture: 'use',
    };
  }

  return continueResult(input, state, content.type === 'learning_feedback' ? { textSplitting: 'disabled' } : undefined);
}

async function afterDestinationAuthorized(
  input: DeliveryPolicyStageInput,
  recordEvent: LearningDeliveryPolicyDependencies['recordRuntimeEvent'],
): Promise<DeliveryPolicyStageResult> {
  const state = stateOf(input.state);
  if (input.message.content.type === 'learning_activity' && state.learning) {
    const session = asSession(input.session);
    const prepared = runLearningPreflight(input.message, 'learning_activity', session, recordEvent, () =>
      prepareLearningActivity({
        session,
        messageOutId: input.message.id,
        platformId: input.message.platform_id,
        channelType: input.message.channel_type,
        threadId: input.message.thread_id,
        rawManifest: input.message.content.learning_activity,
        adapter: state.learning!.adapter,
      }),
    );
    input.message.content.text = prepared.text;
    input.message.content.inline_keyboard = prepared.inlineKeyboard;
    if (prepared.forceReply) input.message.content.force_reply = true;
    else delete input.message.content.force_reply;
    return continueResult(input, state, { textSplitting: 'disabled' });
  }
  if (isLearningActivityLead(input.message.content) && state.learning) {
    const session = asSession(input.session);
    runLearningPreflight(input.message, 'learning_activity_lead', session, recordEvent, () =>
      checkLearningActivityLead({
        session,
        rawManifest: input.message.content.learning_activity_lead,
        adapter: state.learning!.adapter,
      }),
    );
  }
  return continueResult(input, state);
}

async function beforeChannelSend(input: DeliveryPolicyStageInput): Promise<DeliveryPolicyStageResult> {
  const state = stateOf(input.state);
  const content = input.message.content;
  state.handoffLearning = state.learning
    ? {
        adapter: state.learning.adapter,
        actorUserId: state.learning.actorUserId,
        autoTriggered: state.trigger?.autoTriggered ?? false,
      }
    : state.trigger?.actorUserId
      ? {
          adapter: state.trigger.adapter,
          actorUserId: state.trigger.actorUserId,
          autoTriggered: state.trigger.autoTriggered,
        }
      : null;
  if (state.handoffLearning && (content.type === 'learning_turn' || isLearningHandoffContent(content))) {
    content.compact_tables = true;
  } else {
    delete content.compact_tables;
  }
  state.preparedHandoff =
    input.message.channel_type === 'telegram' &&
    state.handoffLearning &&
    content.type !== 'learning_turn' &&
    isLearningHandoffContent(content)
      ? prepareLearningHandoffIfEligible({
          session: asSession(input.session),
          adapter: state.handoffLearning.adapter,
          messageOutId: input.message.id,
          platformId: input.message.platform_id,
          channelType: input.message.channel_type,
          threadId: input.message.thread_id,
          autoTriggered: state.handoffLearning.autoTriggered,
          postFeedback: content.type === 'learning_feedback',
        })
      : null;
  if (state.preparedHandoff) {
    content.inline_keyboard = state.preparedHandoff.inlineKeyboard;
    return continueResult(input, state, { textSplitting: 'enabled-with-final-controls' });
  }
  return continueResult(input, state);
}

async function completeAttempt(input: DeliveryPolicyCompletionInput): Promise<void> {
  try {
    await completeDeliveryAttempt(input);
  } finally {
    const suppressed = stateOf(input.state).skipReason === 'stale';
    if (input.attempt.outcome !== 'retrying' && !suppressed)
      notifyCourseChanged(asSession(input.session).agent_group_id);
  }
}

async function completeDeliveryAttempt(input: DeliveryPolicyCompletionInput): Promise<void> {
  const state = stateOf(input.state);
  const { attempt, message } = input;
  const session = asSession(input.session);

  if (attempt.outcome === 'retrying') return;
  if (attempt.outcome === 'permanent-cancelled') {
    const contentType = message.content.type;
    if (contentType === 'learning_activity') releaseUndeliveredLearningActivity(message.id);
    if (isLearningContentType(contentType) || message.kind === LEARNING_COMMAND_KIND) {
      await noteCancelledLearningDelivery(
        session,
        message,
        typeof contentType === 'string' ? contentType : message.kind,
        attempt.errorSummary ??
          (attempt.error instanceof Error ? attempt.error.message : String(attempt.error ?? 'unknown')),
      );
    }
    return;
  }

  if (state.skipReason) {
    const receipt =
      state.skipReason === 'stale'
        ? STALE_RUNTIME_LEARNING_SUPPRESSION_ID
        : state.skipReason === 'turn-visible'
          ? (state.turnLedger?.platform_message_id ?? null)
          : state.skipReason === 'feedback-completed' && attempt.outcome === 'captured'
            ? attempt.firstPlatformMessageId
            : null;
    await attempt.markDeliveredOnce(receipt);
    return;
  }

  let turnState: 'committed' | 'rejected' | null = null;
  if (message.content.type === 'learning_turn' && state.preparedTurn && state.learning) {
    markLearningDeliveryVisible({ operationId: message.id, platformMessageId: attempt.firstPlatformMessageId });
    turnState = completeLearningTurn(state.preparedTurn, {
      session,
      adapter: state.learning.adapter,
      actorUserId: state.learning.actorUserId,
      messageOutId: message.id,
    });
  }
  if (state.preparedFeedback && state.learning) {
    completeLearningFeedback(state.preparedFeedback, {
      session,
      adapter: state.learning.adapter,
      actorUserId: state.learning.actorUserId,
      messageOutId: message.id,
    });
  }

  await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);

  if (
    attempt.outcome === 'accepted' &&
    attempt.firstPlatformMessageId &&
    message.content.type === 'learning_activity'
  ) {
    updateLearningActivityPlatformMessage(message.id, attempt.firstPlatformMessageId);
  }
  if (attempt.outcome === 'accepted' && state.preparedHandoff && state.handoffLearning) {
    try {
      const handoffMessageId = attempt.finalPlatformMessageId ?? attempt.firstPlatformMessageId;
      if (handoffMessageId) updateLearningHandoffPlatformMessage(message.id, handoffMessageId);
      await scheduleLearningAutoAdvance({
        session,
        message,
        handoff: state.preparedHandoff,
        actorUserId: state.handoffLearning.actorUserId,
      });
    } catch (err) {
      log.error('Learning handoff post-delivery bookkeeping failed', {
        messageId: message.id,
        sessionId: session.id,
        handoffId: state.preparedHandoff.handoffId,
        err,
      });
    }
  }

  if (turnState === 'committed' && message.channel_type === 'telegram' && state.handoffLearning) {
    try {
      const handoff = prepareLearningHandoffIfEligible({
        session,
        adapter: state.handoffLearning.adapter,
        messageOutId: message.id,
        platformId: message.platform_id,
        channelType: message.channel_type,
        threadId: message.thread_id,
        autoTriggered: state.handoffLearning.autoTriggered,
      });
      if (handoff) {
        if (attempt.outcome === 'captured') {
          message.content.inline_keyboard = handoff.inlineKeyboard;
        } else {
          const controlsMessageId = await attempt.sendFollowUp({
            kind: 'chat',
            content: { text: '选择下一步：', inline_keyboard: handoff.inlineKeyboard },
          });
          if (controlsMessageId) updateLearningHandoffPlatformMessage(message.id, controlsMessageId);
          await scheduleLearningAutoAdvance({
            session,
            message,
            handoff,
            actorUserId: state.handoffLearning.actorUserId,
          });
        }
      }
    } catch (err) {
      log.error('Post-commit learning handoff delivery failed', { messageId: message.id, sessionId: session.id, err });
    }
  }
}

export function createLearningDeliveryPolicy(
  dependencies: LearningDeliveryPolicyDependencies,
): Readonly<DeliveryPolicy> {
  return Object.freeze({
    componentId: 'module:learning',
    afterContentParsed: (input) => afterContentParsed(input, dependencies.recordRuntimeEvent),
    afterDestinationAuthorized: (input) => afterDestinationAuthorized(input, dependencies.recordRuntimeEvent),
    beforeChannelSend,
    completeAttempt,
  } satisfies DeliveryPolicy);
}
