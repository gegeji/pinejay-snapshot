import * as auditEvents from '../../shared/db/audit-events.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { getLogicalChannelForBinding, getPrivateChatBinding } from '../../shared/db/logical-channels.js';
import { findSessionForLogicalChannel } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import { writeSystemChat } from '../../shared/host-ops/system-chat.js';
import type { AuditStatus } from '../../shared/types.js';
import type { ChannelRoute, TaskUpdate } from '../../shared/contracts/host-capabilities.js';
import { schedulingHost } from './host-context.js';

interface SchedulingAuditEvidence {
  hasPriorEvent: boolean;
  finalStatus: AuditStatus | null;
}

interface SchedulingReplay {
  touched: 0;
  replay: true;
  replayStatus: AuditStatus;
  unresolvedPriorAudit?: boolean;
}

function auditScheduling(
  session: DeliveryActionSession,
  action: string,
  taskId: string,
  status: AuditStatus,
  summary: string,
  metadata: Record<string, unknown> = {},
  context?: DeliveryActionContext,
): void {
  auditEvents.recordAuditEvent({
    actorKind: 'agent',
    actorId: session.agent_group_id,
    action,
    status,
    targetKind: 'task',
    targetId: taskId,
    operationId: context?.messageId,
    causationId: context?.messageId,
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    messagingGroupId: session.messaging_group_id,
    summary,
    metadata,
  });
}

function getSchedulingAuditEvidence(
  action: string,
  taskId: string,
  context?: DeliveryActionContext,
): SchedulingAuditEvidence {
  if (!context?.messageId) return { hasPriorEvent: false, finalStatus: null };

  const matching = auditEvents.getAuditEvents({ operationId: context.messageId, limit: 100 }).filter((event) => {
    return event.action === action && event.target_kind === 'task' && event.target_id === taskId;
  });
  const finalEvent = matching.find((event) => event.status !== 'requested');

  return {
    hasPriorEvent: matching.length > 0,
    finalStatus: finalEvent?.status ?? null,
  };
}

function schedulingReplay(evidence: SchedulingAuditEvidence): SchedulingReplay | null {
  if (evidence.finalStatus && evidence.finalStatus !== 'failed') {
    return { touched: 0, replay: true, replayStatus: evidence.finalStatus };
  }
  if (evidence.hasPriorEvent && !evidence.finalStatus) {
    return { touched: 0, replay: true, replayStatus: 'failed', unresolvedPriorAudit: true };
  }
  return null;
}

function isSchedulingReplay(result: { replay?: boolean; replayStatus?: AuditStatus }): result is SchedulingReplay {
  return result.replay === true && typeof result.replayStatus === 'string';
}

function replayMetadata(result: { replay?: boolean; replayStatus?: AuditStatus; unresolvedPriorAudit?: boolean }) {
  return {
    ...(result.replay ? { replay: true } : {}),
    ...(result.replayStatus && result.replayStatus !== 'succeeded' ? { previous_status: result.replayStatus } : {}),
    ...(result.unresolvedPriorAudit ? { unresolved_prior_audit: true } : {}),
  };
}

function runSchedulingMutation<T>(
  session: DeliveryActionSession,
  action: string,
  taskId: string,
  mutate: (evidence: SchedulingAuditEvidence) => T,
  finalStatus: (result: T) => AuditStatus,
  finalSummary: (result: T) => string,
  finalMetadata: (result: T) => Record<string, unknown> = () => ({}),
  context?: DeliveryActionContext,
): T {
  const evidence = getSchedulingAuditEvidence(action, taskId, context);
  auditScheduling(session, action, taskId, 'requested', `Requested ${action} for task ${taskId}.`, {}, context);

  let result: T;
  try {
    result = mutate(evidence);
  } catch (err) {
    try {
      auditScheduling(session, action, taskId, 'failed', err instanceof Error ? err.message : String(err), {}, context);
    } catch (auditErr) {
      log.error('Failed to record scheduling mutation failure audit', {
        action,
        taskId,
        sessionId: session.id,
        err: auditErr,
      });
    }
    throw err;
  }

  try {
    auditScheduling(session, action, taskId, finalStatus(result), finalSummary(result), finalMetadata(result), context);
  } catch (err) {
    log.error('Failed to record final scheduling audit after mutation', {
      action,
      taskId,
      sessionId: session.id,
      err,
    });
    throw err;
  }

  return result;
}

export const QUIET_FOLLOW_UP = 'follow-up';

function quietRoute(session: DeliveryActionSession, fallback: ChannelRoute): ChannelRoute {
  const chat = session.logical_channel_id
    ? getPrivateChatBinding(session.logical_channel_id, session.agent_group_id)
    : undefined;
  return chat
    ? { platformId: chat.binding.platform_id, channelType: chat.binding.channel_type, threadId: chat.binding.thread_id }
    : fallback;
}

function quietHomeSession(session: DeliveryActionSession, route: ChannelRoute): DeliveryActionSession {
  if (session.logical_channel_id || !route.channelType || !route.platformId) return session;
  const found = getLogicalChannelForBinding(route.channelType, route.platformId, route.threadId);
  if (!found || found.channel.agent_group_id !== session.agent_group_id) return session;
  const home = findSessionForLogicalChannel(session.agent_group_id, found.channel.id);
  if (!home || home.id === session.id) return session;
  return {
    id: home.id,
    agent_group_id: home.agent_group_id,
    messaging_group_id: home.messaging_group_id,
    thread_id: home.thread_id,
    logical_channel_id: home.logical_channel_id,
  };
}

function taskExists(session: DeliveryActionSession, taskId: string): boolean {
  return schedulingHost
    .get()
    .sessions.query.listTasks(session.agent_group_id, session.id, { seriesOrId: taskId })
    .some((task) => task.id === taskId);
}

function schedulingNotificationAlreadySent(result: { touched: number; replay?: boolean }): boolean {
  return result.touched === 0 && result.replay === true;
}

const LIST_TASKS_HINT = 'Call list_tasks to see the current task ids and retry with the id shown there.';

function noLiveTaskNotice(action: string, taskId: string): string {
  return `${action}: no live task matched id "${taskId}". Nothing was changed. ${LIST_TASKS_HINT}`;
}

function notifyMutationMissed(session: DeliveryActionSession, text: string): void {
  writeSystemChat(session, text, { idPrefix: 'sys', wake: true });
}

function statusMutationMissNotice(
  action: 'cancel_task' | 'pause_task' | 'resume_task',
  session: DeliveryActionSession,
  taskId: string,
): string {
  if (action !== 'cancel_task') {
    const live = schedulingHost.get().sessions.query.listTasks(session.agent_group_id, session.id, {
      seriesOrId: taskId,
      statuses: ['pending', 'paused'],
    });
    if (action === 'pause_task' && live.some((task) => task.status === 'paused')) {
      return `pause_task: task "${taskId}" is already paused. Nothing was changed.`;
    }
    if (action === 'resume_task' && live.some((task) => task.status === 'pending')) {
      return `resume_task: task "${taskId}" is not paused, it is already scheduled. Nothing was changed.`;
    }
  }
  return noLiveTaskNotice(action, taskId);
}

export async function handleScheduleTask(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context?: DeliveryActionContext,
): Promise<void> {
  const taskId = content.taskId as string;
  const prompt = content.prompt as string;
  const script = content.script as string | null;
  const processAfter = content.processAfter as string;
  const recurrence = (content.recurrence as string) || null;
  const replayPolicy = content.replayPolicy === 'park' ? 'park' : null;
  const quiet = content.quiet === true;
  const scheduledRoute: ChannelRoute = {
    platformId: (content.platformId as string) ?? null,
    channelType: (content.channelType as string) ?? null,
    threadId: (content.threadId as string) ?? null,
  };
  const extraContent = {
    ...(replayPolicy ? { replayPolicy } : {}),
    ...(quiet ? { proactive: QUIET_FOLLOW_UP } : {}),
  };
  const target = quiet ? quietHomeSession(session, scheduledRoute) : session;

  const result = runSchedulingMutation(
    session,
    'schedule_task',
    taskId,
    (evidence) => {
      const replay = schedulingReplay(evidence);
      if (replay) return { ...replay, conflict: false };
      if (taskExists(target, taskId)) {
        return { replay: false, conflict: true };
      }
      schedulingHost.get().agent.runTask(target.agent_group_id, {
        session: { kind: 'session', sessionId: target.id },
        id: taskId,
        prompt,
        script,
        processAfter,
        recurrence,
        route: quiet ? quietRoute(target, scheduledRoute) : scheduledRoute,
        ...(quiet ? { suppressResultText: true } : {}),
        ...(Object.keys(extraContent).length > 0 ? { extraContent } : {}),
        dedupe: 'none',
      });
      return { touched: 1, replay: false, conflict: false };
    },
    (mutation) => (mutation.conflict ? 'rejected' : isSchedulingReplay(mutation) ? mutation.replayStatus : 'succeeded'),
    (mutation) =>
      mutation.conflict
        ? `Task ${taskId} already exists for a different operation.`
        : isSchedulingReplay(mutation)
          ? `Schedule task ${taskId} replay preserved previous ${mutation.replayStatus} outcome.`
          : `Scheduled task ${taskId}.`,
    (mutation) => ({
      recurrence,
      processAfter,
      ...(quiet ? { quiet: true } : {}),
      ...replayMetadata(mutation),
      ...(mutation.conflict ? { conflict: 'task_id_exists' } : {}),
    }),
    context,
  );
  log.info(
    result.conflict
      ? 'Schedule task rejected: id exists'
      : result.replay
        ? 'Scheduled task replay ignored'
        : 'Scheduled task created',
    {
      taskId,
      processAfter,
      recurrence,
    },
  );
}

function makeStatusMutationHandler(spec: {
  action: 'cancel_task' | 'pause_task' | 'resume_task';
  mutate: (session: DeliveryActionSession, taskId: string) => number;
  verbBase: string;
  verbPast: string;
  logMessage: string;
}) {
  return async function (
    content: Record<string, unknown>,
    session: DeliveryActionSession,
    context?: DeliveryActionContext,
  ): Promise<void> {
    const taskId = content.taskId as string;
    const result = runSchedulingMutation(
      session,
      spec.action,
      taskId,
      (evidence) => {
        const replay = schedulingReplay(evidence);
        if (replay) return replay;
        const touched = spec.mutate(session, taskId);
        return { touched, replay: false };
      },
      (mutation) =>
        mutation.touched > 0 ? 'succeeded' : isSchedulingReplay(mutation) ? mutation.replayStatus : 'rejected',
      (mutation) =>
        isSchedulingReplay(mutation)
          ? `${spec.verbBase} task ${taskId} replay preserved previous ${mutation.replayStatus} outcome.`
          : `${spec.verbPast} task ${taskId}; touched ${mutation.touched} row(s).`,
      (mutation) => ({ touched: mutation.touched, ...replayMetadata(mutation) }),
      context,
    );
    log.info(spec.logMessage, { taskId, touched: result.touched, replay: result.replay });
    if (result.touched === 0 && !schedulingNotificationAlreadySent(result)) {
      notifyMutationMissed(session, statusMutationMissNotice(spec.action, session, taskId));
    }
  };
}

export const handleCancelTask = makeStatusMutationHandler({
  action: 'cancel_task',
  mutate: (session, taskId) => schedulingHost.get().agent.cancelTask(session.agent_group_id, session.id, taskId),
  verbBase: 'Cancel',
  verbPast: 'Cancelled',
  logMessage: 'Task cancelled',
});

export const handlePauseTask = makeStatusMutationHandler({
  action: 'pause_task',
  mutate: (session, taskId) => schedulingHost.get().agent.pauseTask(session.agent_group_id, session.id, taskId),
  verbBase: 'Pause',
  verbPast: 'Paused',
  logMessage: 'Task paused',
});

export const handleResumeTask = makeStatusMutationHandler({
  action: 'resume_task',
  mutate: (session, taskId) => schedulingHost.get().agent.resumeTask(session.agent_group_id, session.id, taskId),
  verbBase: 'Resume',
  verbPast: 'Resumed',
  logMessage: 'Task resumed',
});

export function notifyAgent(session: DeliveryActionSession, text: string): void {
  writeSystemChat(session, text, { idPrefix: 'sys', wake: false });
}

export async function handleUpdateTask(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context?: DeliveryActionContext,
): Promise<void> {
  const taskId = content.taskId as string;
  const update: TaskUpdate = {};
  if (typeof content.prompt === 'string') update.prompt = content.prompt;
  if (typeof content.processAfter === 'string') update.processAfter = content.processAfter;
  if (content.recurrence === null || typeof content.recurrence === 'string') {
    update.recurrence = content.recurrence as string | null;
  }
  if (content.script === null || typeof content.script === 'string') {
    update.script = content.script as string | null;
  }
  const fields = Object.keys(update);
  const result = runSchedulingMutation(
    session,
    'update_task',
    taskId,
    (evidence) => {
      const replay = schedulingReplay(evidence);
      if (replay) return replay;
      return {
        touched: schedulingHost.get().agent.updateTask(session.agent_group_id, session.id, taskId, update),
        replay: false,
      };
    },
    (mutation) =>
      mutation.touched > 0 ? 'succeeded' : isSchedulingReplay(mutation) ? mutation.replayStatus : 'rejected',
    (mutation) =>
      isSchedulingReplay(mutation)
        ? `Update task ${taskId} replay preserved previous ${mutation.replayStatus} outcome.`
        : `Updated task ${taskId}; touched ${mutation.touched} row(s).`,
    (mutation) => ({ touched: mutation.touched, fields, ...replayMetadata(mutation) }),
    context,
  );
  log.info('Task updated', { taskId, touched: result.touched, fields });
  if (result.touched === 0 && !schedulingNotificationAlreadySent(result)) {
    notifyMutationMissed(session, noLiveTaskNotice('update_task', taskId));
  }
}
