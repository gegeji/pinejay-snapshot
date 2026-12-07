import type {
  AgentNotifyMessage,
  AgentNotifyOptions,
  InboundTurnView,
  OutboundMessage,
  WriteResult,
} from '../../shared/contracts/host-capabilities.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { findSessionByAgentGroup, findSessionForLogicalChannel, getSession } from '../../shared/db/sessions.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { log } from '../../shared/log.js';
import { canAccessAgentGroup } from '../../core/permissions/access.js';
import { isOwner } from '../../core/permissions/db/user-roles.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { notifyCourseChanged } from './course-events.js';
import { learningHost } from './host-context.js';
import { loadLearningDomainAdapter } from './adapter.js';
import { applyLearningCourseUpdate, getEffectiveLearningAdapter } from './course.js';
import {
  consumeLearningAction,
  getLearningActionContext,
  learningCourseKey,
  listLearningActionOptions,
  recordLearningEvidence,
  updateLearningState,
  type LearningActivityRow,
} from './store.js';
import { consumeLearningHandoffAction, getLearningHandoffActionContext, type LearningHandoffRow } from './handoff.js';
import { disabledSelectionRows, type LearningSelection } from './selection-keyboard.js';
import type {
  LearningCourseUpdateInput,
  LearningEvidenceInput,
  LearningHandoffActionKey,
  LearningStateUpdateInput,
} from './types.js';

export const LEARNING_COMMAND_KIND = 'learning_command';
export const LEARNING_RESPONSE_KIND = 'chat';

export type LearningNotify = (
  agentGroupId: string,
  sessionId: string,
  message: AgentNotifyMessage,
  options?: AgentNotifyOptions,
) => Promise<WriteResult>;

export function learningNotify(): LearningNotify {
  return (...args) => learningHost.get().agent.notify(...args);
}

function routeOf(route: { platformId: string | null; channelType: string | null; threadId: string | null }) {
  return { platformId: route.platformId, channelType: route.channelType, threadId: route.threadId };
}

export class LearningCourseStartWakeError extends Error {
  constructor(cause: unknown) {
    super(`learning course start wake failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'LearningCourseStartWakeError';
  }
}

export function learningActorOf(turn: InboundTurnView | null): string | null {
  return turn?.authority?.actorUserId ?? null;
}

export function isSupersededTurn(turn: InboundTurnView | null): boolean {
  if (!turn?.authority) return true;
  return turn.authority.superseded;
}

export function learningActorMatches(learnerKey: string, actorUserId: string | null): boolean {
  if (!actorUserId) return false;
  return learnerKey === 'owner' ? isOwner(actorUserId) : learnerKey === actorUserId;
}

export function assertLearningActor(
  adapter: { learner_key?: string },
  actorUserId: string | null,
  evidence: { courseKey?: string; operationType?: string } = {},
): asserts actorUserId is string {
  const learnerKey = adapter.learner_key ?? 'owner';
  if (!learningActorMatches(learnerKey, actorUserId)) {
    throw new PermanentDeliveryError(`learning mutation is not authorized for learner ${learnerKey}`, {
      reason: 'learning-actor-unauthorized',
      throwSite: 'src/extensions/learning/index.ts:assertLearningActor',
      errorClass: 'AuthorizationError',
      evidence: {
        ...(evidence.courseKey ? { courseKey: evidence.courseKey } : {}),
        ...(evidence.operationType ? { operationType: evidence.operationType } : {}),
      },
    });
  }
}

const LEARNING_CONTENT_TYPES = new Set(['learning_turn', 'learning_activity', 'learning_feedback']);

export function isLearningContentType(contentType: unknown): boolean {
  return typeof contentType === 'string' && LEARNING_CONTENT_TYPES.has(contentType);
}

export function noteCancelledLearningDelivery(
  session: { id: string; agent_group_id: string },
  msg: { id: string; platform_id: string | null; channel_type: string | null; thread_id: string | null },
  contentType: string,
  reason: string,
  deps: { notify?: LearningNotify } = {},
): Promise<WriteResult> {
  return (deps.notify ?? learningNotify())(
    session.agent_group_id,
    session.id,
    {
      id: `learning-delivery-cancelled:${msg.id}`,
      kind: LEARNING_RESPONSE_KIND,
      route: { platformId: msg.platform_id, channelType: msg.channel_type, threadId: msg.thread_id },
      content: JSON.stringify({
        type: 'learning_delivery_cancelled',
        sender: 'NanoClaw host',
        text: [
          '[LEARNING DELIVERY CANCELLED]',
          `Operation: ${msg.id}`,
          `Content type: ${contentType}`,
          `Reason: ${reason}`,
          'The learner never saw this reply, and no learning state was committed for it.',
          'Treat that lesson as untaught. Do not assume it landed; re-teach it if it is still the right next step.',
        ].join('\n'),
        operation_id: msg.id,
        content_type: contentType,
        reason,
      }),
    },
    { trigger: false },
  );
}

const composingNoticeBySession = new Map<string, string>();

const COMPOSING_NOTICE_CACHE_LIMIT = 256;

export const LEARNING_COMPOSING_NOTICE = '正在写这一讲，写完就发给你。你刚发的消息我看到了，会接着处理。';

export function notifyLearnerLectureInProgress(
  session: Pick<Session, 'id' | 'agent_group_id'>,
  agentGroup: AgentGroup,
  route: { platformId: string | null; channelType: string | null; threadId: string | null },
  waitingMessageId: string,
  deps: {
    loadAdapter?: typeof loadLearningDomainAdapter;
    claimIds?: () => string[];
    send?: (agentGroupId: string, sessionId: string, message: OutboundMessage) => WriteResult;
  } = {},
): boolean {
  if (!route.platformId || !route.channelType) return false;
  let adapter: ReturnType<typeof loadLearningDomainAdapter>;
  try {
    adapter = (deps.loadAdapter ?? loadLearningDomainAdapter)(agentGroup);
  } catch {
    return false;
  }
  if (!adapter) return false;

  let claims: string[];
  try {
    claims = deps.claimIds
      ? deps.claimIds()
      : learningHost.get().query.processingClaimIds(session.agent_group_id, session.id);
  } catch (err) {
    log.warn('learning: could not read processing claims for composing notice', { sessionId: session.id, err });
    return false;
  }
  if (claims.length === 0) {
    composingNoticeBySession.delete(session.id);
    return false;
  }

  const turnKey = [...claims].sort()[0];
  if (composingNoticeBySession.get(session.id) === turnKey) return false;
  if (composingNoticeBySession.size >= COMPOSING_NOTICE_CACHE_LIMIT) composingNoticeBySession.clear();
  composingNoticeBySession.set(session.id, turnKey);

  const send = deps.send ?? ((...args) => learningHost.get().messages.send(...args));
  send(session.agent_group_id, session.id, {
    id: `learning-composing:${session.id}:${turnKey}`,
    kind: 'chat',
    platformId: route.platformId,
    channelType: route.channelType,
    threadId: route.threadId,
    inReplyTo: waitingMessageId,
    content: JSON.stringify({ text: LEARNING_COMPOSING_NOTICE }),
  });
  return true;
}

export interface LearningCommandContext {
  operationId: string;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
}

export interface LearningCommandDeps {
  resolveSession?: typeof getSession;
  resolveAgentGroup?: typeof getAgentGroup;
  loadAdapter?: typeof loadLearningDomainAdapter;
  notify?: LearningNotify;
}

export async function dispatchLearningCommand(
  content: Record<string, unknown>,
  sessionId: string,
  actorUserId: string | null,
  command: LearningCommandContext,
  deps: LearningCommandDeps = {},
): Promise<void> {
  await runLearningCommand(content, sessionId, actorUserId, command, deps);
  const session = (deps.resolveSession ?? getSession)(sessionId);
  if (session) notifyCourseChanged(session.agent_group_id);
}

async function runLearningCommand(
  content: Record<string, unknown>,
  sessionId: string,
  actorUserId: string | null,
  command: LearningCommandContext,
  deps: LearningCommandDeps = {},
): Promise<void> {
  const session = (deps.resolveSession ?? getSession)(sessionId);
  if (!session) throw new Error(`learning command session not found: ${sessionId}`);
  const group = (deps.resolveAgentGroup ?? getAgentGroup)(session.agent_group_id);
  if (!group) throw new Error(`learning command agent group not found: ${session.agent_group_id}`);
  const baseAdapter = (deps.loadAdapter ?? loadLearningDomainAdapter)(group);
  if (!baseAdapter) throw new Error(`learning runtime is not enabled for ${group.id}`);
  const courseKey = learningCourseKey(session);
  assertLearningActor(baseAdapter, actorUserId, { courseKey, operationType: String(content.type) });
  const learnerKey = baseAdapter.learner_key ?? 'owner';

  if (content.type === 'update_learning_course') {
    const result = applyLearningCourseUpdate({
      courseKey,
      learnerKey,
      adapter: baseAdapter,
      operationId: command.operationId,
      actorUserId,
      update: content.update as LearningCourseUpdateInput,
    });
    if (result.revision.action === 'start') {
      const start: AgentNotifyMessage = {
        id: `learning-course-start:${command.operationId}`,
        kind: LEARNING_RESPONSE_KIND,
        route: routeOf(command),
        content: JSON.stringify({
          type: 'learning_course_start',
          sender: 'Learner via explicit course confirmation',
          senderId: actorUserId,
          course_key: courseKey,
          course_version: result.revision.course_version,
          text: [
            '[COURSE START CONFIRMED]',
            `Course: ${courseKey}`,
            `Active course version: ${result.revision.course_version}`,
            'The learner explicitly confirmed starting the registered course.',
            'Teach exactly one substantive first segment from the current runtime plan, then stop and wait for learner direction.',
            'Do not send a learning activity unless the learner separately and explicitly requested practice, a quiz, or retrieval review.',
          ].join('\n'),
        }),
        authenticatedActorUserId: actorUserId,
      };
      try {
        await (deps.notify ?? learningNotify())(session.agent_group_id, session.id, start);
      } catch (err) {
        throw new LearningCourseStartWakeError(err);
      }
    }
    return;
  }

  const adapter = getEffectiveLearningAdapter(courseKey, learnerKey, baseAdapter);
  if (content.type === 'record_learning_event') {
    recordLearningEvidence({
      session,
      adapter,
      evidence: content.evidence as LearningEvidenceInput,
      actorUserId,
    });
    return;
  }
  if (content.type === 'update_learning_state') {
    const update = content.update as LearningStateUpdateInput;
    if (update?.event === 'feedback_delivered') {
      throw new Error('feedback_delivered must use the host-confirmed learning_feedback delivery path');
    }
    updateLearningState({
      session,
      adapter,
      update,
      actorUserId,
    });
    return;
  }
  throw new Error('unknown learning command');
}

export interface LearningTelegramCallback {
  id: string;
  data: string;
  from: { id: number; username?: string };
  message: {
    message_id: number;
    message_thread_id?: number;
    chat: { id: number; type?: string };
  };
}

export interface LearningCallbackDeps {
  answerCallbackQuery: (args: { callback_query_id: string; text?: string; show_alert?: boolean }) => Promise<unknown>;
  editMessageReplyMarkup: (args: { chat_id: number; message_id: number; reply_markup?: unknown }) => Promise<unknown>;
  getActionContext?: typeof getLearningActionContext;
  consumeAction?: typeof consumeLearningAction;
  canAccess?: typeof canAccessAgentGroup;
  resolveSession?: typeof activeSessionForActivity;
  notify?: LearningNotify;
}

export interface LearningHandoffCallbackDeps {
  answerCallbackQuery: LearningCallbackDeps['answerCallbackQuery'];
  editMessageReplyMarkup: LearningCallbackDeps['editMessageReplyMarkup'];
  getActionContext?: typeof getLearningHandoffActionContext;
  consumeAction?: typeof consumeLearningHandoffAction;
  canAccess?: typeof canAccessAgentGroup;
  resolveSession?: typeof activeSessionForHandoff;
  notify?: LearningNotify;
  cancelAuto?: typeof cancelPendingAutoAdvances;
}

function callbackMatchesActivity(callback: LearningTelegramCallback, activity: LearningActivityRow): boolean {
  if (activity.channel_type !== 'telegram' || !activity.platform_id?.startsWith('telegram:')) return false;
  const chatId = activity.platform_id.slice('telegram:'.length).split(':')[0];
  if (chatId !== String(callback.message.chat.id)) return false;
  if (activity.thread_id) {
    const expectedThread = activity.thread_id.split(':').at(-1);
    if (expectedThread !== String(callback.message.message_thread_id ?? '')) return false;
  }
  return true;
}

function activeSessionForActivity(activity: LearningActivityRow) {
  if (!activity.course_key.startsWith('agent:')) {
    const current = findSessionForLogicalChannel(activity.agent_group_id, activity.course_key);
    if (current) return current;
  }
  const original = getSession(activity.session_id);
  if (original?.status === 'active') return original;
  return findSessionByAgentGroup(activity.agent_group_id);
}

function callbackMatchesHandoff(callback: LearningTelegramCallback, handoff: LearningHandoffRow): boolean {
  if (handoff.channel_type !== 'telegram' || !handoff.platform_id?.startsWith('telegram:')) return false;
  const chatId = handoff.platform_id.slice('telegram:'.length).split(':')[0];
  if (chatId !== String(callback.message.chat.id)) return false;
  if (handoff.thread_id) {
    const expectedThread = handoff.thread_id.split(':').at(-1);
    if (expectedThread !== String(callback.message.message_thread_id ?? '')) return false;
  }
  return true;
}

function activeSessionForHandoff(handoff: LearningHandoffRow) {
  if (!handoff.course_key.startsWith('agent:')) {
    const current = findSessionForLogicalChannel(handoff.agent_group_id, handoff.course_key);
    if (current) return current;
  }
  const original = getSession(handoff.session_id);
  if (original?.status === 'active') return original;
  return findSessionByAgentGroup(handoff.agent_group_id);
}

function cancelPendingAutoAdvances(agentGroupId: string, sessionId: string): void {
  learningHost.get().agent.settlePendingMessages(agentGroupId, sessionId, { contentType: 'learning_auto_advance' });
}

function navigationInstruction(action: LearningHandoffActionKey): string {
  switch (action) {
    case 'continue':
      return 'Teach one substantive next main-path segment. Do not send an activity unless the learner separately asks for practice. Record teaching_delivered when appropriate, then end after one learner-visible reply; the host attaches the next controls.';
    case 'reexplain':
      return 'Keep the current concept and explain it with a materially different representation, analogy, or causal decomposition. Do not quiz. End after one learner-visible reply.';
    case 'example':
      return 'Keep the current concept and give one concrete worked or real-world example. Do not quiz. End after one learner-visible reply.';
    case 'practice':
      return 'The learner explicitly requested practice. You may send exactly one justified learning activity, following the active episode protocol. Do not chain another activity.';
    case 'enable_auto':
      return 'Bounded continuous teaching is enabled. Teach the first of at most three additional substantive micro-lessons now. Do not send an activity. Record teaching_delivered when appropriate and end after one learner-visible reply; the host schedules the remaining bounded turns.';
    case 'pause_auto':
      return 'Continuous teaching is paused.';
  }
}

export type LearningActionOrigin = 'telegram' | 'web';
export type LearningActionFamily = 'handoff' | 'response';

export interface LearningActionReceipt {
  selected(selection: LearningSelection): Promise<void>;
  cleared(): Promise<void>;
}

export interface LearningActionOutcome {
  status: 'accepted' | 'duplicate' | 'stale' | 'unknown';
  selectedLabel: string | null;
}

export interface CompleteLearningActionArgs {
  family: LearningActionFamily;
  token: string;
  origin: LearningActionOrigin;
  actorUserId: string;
  requestId: string;
  receipt?: LearningActionReceipt;
  onConsumed?: (outcome: LearningActionOutcome) => Promise<void>;
}

export interface CompleteLearningActionDeps {
  consumeHandoff?: typeof consumeLearningHandoffAction;
  consumeResponse?: typeof consumeLearningAction;
  resolveHandoffSession?: typeof activeSessionForHandoff;
  resolveActivitySession?: typeof activeSessionForActivity;
  notify?: LearningNotify;
  cancelAuto?: typeof cancelPendingAutoAdvances;
}

async function projectReceipt(
  receipt: LearningActionReceipt | undefined,
  kind: 'selected' | 'cleared',
  selection: LearningSelection | null,
  failure: { message: string; fields: Record<string, unknown> },
): Promise<void> {
  if (!receipt) return;
  try {
    await (kind === 'selected' && selection ? receipt.selected(selection) : receipt.cleared());
  } catch (err) {
    log.warn(failure.message, { ...failure.fields, err });
  }
}

export async function completeLearningAction(
  args: CompleteLearningActionArgs,
  deps: CompleteLearningActionDeps = {},
): Promise<LearningActionOutcome> {
  return args.family === 'handoff' ? completeHandoffAction(args, deps) : completeResponseAction(args, deps);
}

async function completeHandoffAction(
  args: CompleteLearningActionArgs,
  deps: CompleteLearningActionDeps,
): Promise<LearningActionOutcome> {
  const result = (deps.consumeHandoff ?? consumeLearningHandoffAction)({
    token: args.token,
    callbackQueryId: args.requestId,
    actorUserId: args.actorUserId,
  });
  const outcome: LearningActionOutcome = {
    status: result.status,
    selectedLabel: result.status === 'unknown' ? null : result.context.action.selected_label,
  };
  await args.onConsumed?.(outcome);
  if (result.status === 'unknown') return outcome;
  const { handoff, action } = result.context;
  if (result.status === 'stale') {
    await projectReceipt(args.receipt, 'cleared', null, {
      message: 'learning handoff: failed to remove stale Telegram keyboard',
      fields: { handoffId: handoff.id },
    });
    return outcome;
  }
  if (result.status !== 'accepted') return outcome;

  await projectReceipt(
    args.receipt,
    'selected',
    { label: action.selected_label, options: [] },
    {
      message: 'learning handoff: failed to update the selection receipt',
      fields: { handoffId: handoff.id },
    },
  );
  notifyCourseChanged(handoff.agent_group_id);

  const session = (deps.resolveHandoffSession ?? activeSessionForHandoff)(handoff);
  if (!session) {
    log.warn('learning handoff: no active course session to wake', {
      handoffId: handoff.id,
      courseKey: handoff.course_key,
    });
    return outcome;
  }

  const actionKey = action.action_key;
  if (actionKey !== 'enable_auto') (deps.cancelAuto ?? cancelPendingAutoAdvances)(session.agent_group_id, session.id);
  if (actionKey === 'pause_auto') return outcome;

  await (deps.notify ?? learningNotify())(session.agent_group_id, session.id, {
    id: `ln-${handoff.id}-${args.token}`,
    kind: LEARNING_RESPONSE_KIND,
    route: {
      platformId: handoff.platform_id,
      channelType: handoff.channel_type,
      threadId: handoff.thread_id,
    },
    content: JSON.stringify({
      type: 'learning_navigation',
      sender: args.origin === 'web' ? 'Learner via web learning controls' : 'Learner via Telegram learning controls',
      senderId: args.actorUserId,
      text: [
        '[LEARNING NAVIGATION]',
        `Handoff: ${handoff.id}`,
        `Selected action: ${actionKey}`,
        'This is learner navigation, not evidence of mastery. Do not call record_learning_event merely because this button was selected.',
        navigationInstruction(actionKey),
      ].join('\n'),
      handoff_id: handoff.id,
      action_key: actionKey,
      learner_id: args.actorUserId,
      auto_advance: actionKey === 'enable_auto',
    }),
    authenticatedActorUserId: args.actorUserId,
  });
  return outcome;
}

function responseSelection(activityId: string, action: { token: string; label: string }): LearningSelection {
  try {
    const options = listLearningActionOptions(activityId).map((option) => ({
      label: option.label,
      chosen: option.token === action.token,
    }));
    return { label: action.label, options: options.some((option) => option.chosen) ? options : [] };
  } catch (err) {
    log.warn('learning callback: could not read the card options for the receipt', { activityId, err });
    return { label: action.label, options: [] };
  }
}

async function completeResponseAction(
  args: CompleteLearningActionArgs,
  deps: CompleteLearningActionDeps,
): Promise<LearningActionOutcome> {
  const result = (deps.consumeResponse ?? consumeLearningAction)({
    token: args.token,
    callbackQueryId: args.requestId,
    actorUserId: args.actorUserId,
  });
  const outcome: LearningActionOutcome = {
    status: result.status,
    selectedLabel: result.status === 'unknown' ? null : result.context.action.selected_label,
  };
  await args.onConsumed?.(outcome);
  if (result.status === 'unknown') return outcome;
  const { activity, action } = result.context;
  if (result.status === 'stale') {
    await projectReceipt(args.receipt, 'cleared', null, {
      message: 'learning callback: failed to remove stale Telegram keyboard',
      fields: { activityId: activity.id },
    });
    return outcome;
  }
  if (result.status !== 'accepted') return outcome;

  await projectReceipt(args.receipt, 'selected', responseSelection(activity.id, action), {
    message: 'learning callback: failed to update the selection receipt',
    fields: { activityId: activity.id },
  });
  notifyCourseChanged(activity.agent_group_id);

  const session = (deps.resolveActivitySession ?? activeSessionForActivity)(activity);
  if (!session) {
    log.warn('learning callback: no active course session to wake', {
      activityId: activity.id,
      courseKey: activity.course_key,
    });
    return outcome;
  }
  await (deps.notify ?? learningNotify())(session.agent_group_id, session.id, {
    id: `lr-${activity.id}-${args.token}`,
    kind: LEARNING_RESPONSE_KIND,
    route: {
      platformId: activity.platform_id,
      channelType: activity.channel_type,
      threadId: activity.thread_id,
    },
    content: JSON.stringify({
      type: 'learning_response',
      sender: args.origin === 'web' ? 'Learner via web button' : 'Learner via Telegram button',
      senderId: args.actorUserId,
      text: [
        '[LEARNING RESPONSE]',
        `Activity: ${activity.id}`,
        `Move: ${activity.move}`,
        `Selected action: ${action.action_key}`,
        `Selected value: ${action.value_json}`,
        'Continue from this evidence now. Call update_learning_state with event="feedback_delivered", the activity id below, and feedback_text containing concise, specific learner-visible feedback. The host completes the state transition only after that feedback is delivered; do not duplicate it in a final reply. Stop and return control to the learner. Never send another activity in this turn, including drill sequences; continue only after a later learner turn.',
      ].join('\n'),
      activity_id: activity.id,
      move: activity.move,
      action_key: action.action_key,
      value: JSON.parse(action.value_json),
      evidence_key: action.evidence_key,
      learner_id: args.actorUserId,
      frontier_version: result.frontierVersion,
    }),
    authenticatedActorUserId: args.actorUserId,
  });
  return outcome;
}

function telegramReceipt(
  callback: LearningTelegramCallback,
  deps: Pick<LearningCallbackDeps, 'editMessageReplyMarkup'>,
): LearningActionReceipt {
  const edit = (inlineKeyboard: unknown[]) =>
    deps
      .editMessageReplyMarkup({
        chat_id: callback.message.chat.id,
        message_id: callback.message.message_id,
        reply_markup: { inline_keyboard: inlineKeyboard },
      })
      .then(() => undefined);
  return {
    selected: async (selection) => {
      try {
        await edit(disabledSelectionRows(selection).map((row) => row.map((text) => ({ text, disabled: {} }))));
      } catch (err) {
        log.warn('learning: Telegram refused disabled buttons; removing the keyboard', { err });
        await edit([]);
      }
    },
    cleared: () => edit([]),
  };
}

export async function handleLearningHandoffTelegramCallback(
  callback: LearningTelegramCallback,
  deps: LearningHandoffCallbackDeps,
): Promise<void> {
  if (!callback.data.startsWith('lhn:')) return;
  const token = callback.data.slice(4);
  const context = (deps.getActionContext ?? getLearningHandoffActionContext)(token);
  const actorUserId = `telegram:${callback.from.id}`;
  if (!context) {
    await deps.answerCallbackQuery({ callback_query_id: callback.id, text: '这组学习操作已失效。' });
    return;
  }
  const access = (deps.canAccess ?? canAccessAgentGroup)(actorUserId, context.handoff.agent_group_id);
  if (
    !access.allowed ||
    !learningActorMatches(context.handoff.learner_key, actorUserId) ||
    !callbackMatchesHandoff(callback, context.handoff)
  ) {
    await deps.answerCallbackQuery({
      callback_query_id: callback.id,
      text: '无权操作这组学习选项。',
      show_alert: true,
    });
    return;
  }

  await completeLearningAction(
    {
      family: 'handoff',
      token,
      origin: 'telegram',
      actorUserId,
      requestId: callback.id,
      receipt: telegramReceipt(callback, deps),
      onConsumed: async (outcome) => {
        const toast =
          outcome.status === 'accepted'
            ? context.action.action_key === 'pause_auto'
              ? '连续讲解已暂停。'
              : '已收到，正在继续。'
            : outcome.status === 'duplicate'
              ? '这个操作已经处理过了。'
              : outcome.status === 'stale'
                ? '学习状态已更新，请使用最新消息。'
                : '这组学习操作已失效。';
        await deps.answerCallbackQuery({ callback_query_id: callback.id, text: toast });
      },
    },
    {
      consumeHandoff: deps.consumeAction,
      resolveHandoffSession: deps.resolveSession,
      notify: deps.notify,
      cancelAuto: deps.cancelAuto,
    },
  );
}

export async function handleLearningTelegramCallback(
  callback: LearningTelegramCallback,
  deps: LearningCallbackDeps,
): Promise<void> {
  if (!callback.data.startsWith('lui:')) return;
  const actionToken = callback.data.slice(4);
  const context = (deps.getActionContext ?? getLearningActionContext)(actionToken);
  const actorUserId = `telegram:${callback.from.id}`;
  if (!context) {
    await deps.answerCallbackQuery({ callback_query_id: callback.id, text: '这个练习已失效。' });
    return;
  }
  const access = (deps.canAccess ?? canAccessAgentGroup)(actorUserId, context.activity.agent_group_id);
  const learnerMatches = learningActorMatches(context.activity.learner_key, actorUserId);
  if (!access.allowed || !learnerMatches || !callbackMatchesActivity(callback, context.activity)) {
    await deps.answerCallbackQuery({ callback_query_id: callback.id, text: '无权操作这个练习。', show_alert: true });
    return;
  }

  await completeLearningAction(
    {
      family: 'response',
      token: actionToken,
      origin: 'telegram',
      actorUserId,
      requestId: callback.id,
      receipt: telegramReceipt(callback, deps),
      onConsumed: async (outcome) => {
        const toast =
          outcome.status === 'accepted'
            ? '已记录，正在根据你的选择继续。'
            : outcome.status === 'duplicate'
              ? '这个选择已经记录过了。'
              : outcome.status === 'stale'
                ? '练习状态已经更新，请看最新消息。'
                : '这个练习已失效。';
        await deps.answerCallbackQuery({ callback_query_id: callback.id, text: toast });
      },
    },
    {
      consumeResponse: deps.consumeAction,
      resolveActivitySession: deps.resolveSession,
      notify: deps.notify,
    },
  );
}
