import type Database from 'better-sqlite3';

import { getRuntimeEvents, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { log } from '../../shared/log.js';
import { writeOutboundDirect } from '../session/session-manager.js';
import type { Session } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { noticeCopy } from '../../shared/notifications/notice-copy.js';
import { excerpt, renderPlainNotice, type NoticeContent } from '../../shared/notifications/plain-notice.js';

export interface CronTaskFailureNotice {
  messageId: string;
  reason: string;
  tries: number;
}

export type CronFailureCategory = 'rate-limit' | 'timeout' | 'auth' | 'generic';

export function classifyCronFailure(input: {
  reason: string;
  sdkErrorClassification?: string | null;
}): CronFailureCategory {
  if (input.sdkErrorClassification === 'rate-limit' || input.sdkErrorClassification === 'quota') return 'rate-limit';
  if (input.sdkErrorClassification === 'auth') return 'auth';
  if (input.reason === 'claim-stuck' || input.reason === 'absolute-ceiling') return 'timeout';
  return 'generic';
}

const TASK_NAME_CHARS = 20;

export function taskDisplayName(content: { name?: unknown; title?: unknown; prompt?: unknown }): string {
  for (const candidate of [content.name, content.title, content.prompt]) {
    if (typeof candidate === 'string' && excerpt(candidate, TASK_NAME_CHARS))
      return excerpt(candidate, TASK_NAME_CHARS);
  }
  return noticeCopy.scheduledFailure.fallbackName;
}

export function buildCronFailureReceipt(input: {
  category: CronFailureCategory;
  tries: number;
  taskName: string;
  recurring: boolean;
}): NoticeContent {
  const copy = noticeCopy.scheduledFailure;
  const reason = copy.reasons[input.category];
  const body = !input.recurring
    ? copy.once(reason, input.tries)
    : input.category === 'auth'
      ? copy.recurringAuth(reason, input.tries)
      : copy.recurring(reason, input.tries);
  return renderPlainNotice({ headline: copy.headline(input.taskName), body: [body] });
}

const SDK_ERROR_LOOKBACK_MS = 60 * 60 * 1000;

function defaultRecentSdkErrorClassification(sessionId: string): string | null {
  try {
    const events = getRuntimeEvents({
      sessionId,
      kinds: ['agent.sdk-error'],
      sinceOccurredAt: new Date(Date.now() - SDK_ERROR_LOOKBACK_MS).toISOString(),
      limit: 1,
    });
    if (events.length === 0) return null;
    const detail = JSON.parse(events[0].detail_json) as { classification?: string };
    return detail.classification ?? null;
  } catch {
    return null;
  }
}

interface TaskDestination {
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
}

function readSessionRoutingFallback(inDb: Database.Database): TaskDestination {
  try {
    const row = inDb.prepare('SELECT platform_id, channel_type, thread_id FROM session_routing WHERE id = 1').get() as
      { platform_id: string | null; channel_type: string | null; thread_id: string | null } | undefined;
    if (!row) return { platformId: null, channelType: null, threadId: null };
    return { platformId: row.platform_id, channelType: row.channel_type, threadId: row.thread_id };
  } catch {
    return { platformId: null, channelType: null, threadId: null };
  }
}

export interface NotifyCronTaskFailureDeps {
  writeOutbound?: typeof writeOutboundDirect;
  getRecentSdkErrorClassification?: (sessionId: string) => string | null;
  recordRuntimeEvent?: typeof recordRuntimeEvent;
}

export function notifyCronTaskFailure(
  inDb: Database.Database,
  session: Session,
  args: CronTaskFailureNotice,
  deps: NotifyCronTaskFailureDeps = {},
): void {
  const write = deps.writeOutbound ?? writeOutboundDirect;
  const getRecentSdkError = deps.getRecentSdkErrorClassification ?? defaultRecentSdkErrorClassification;
  const recordEvent = deps.recordRuntimeEvent ?? recordRuntimeEvent;

  let row:
    | {
        kind: string;
        content: string;
        recurrence: string | null;
        platform_id: string | null;
        channel_type: string | null;
        thread_id: string | null;
      }
    | undefined;
  try {
    row = inDb
      .prepare('SELECT kind, content, recurrence, platform_id, channel_type, thread_id FROM messages_in WHERE id = ?')
      .get(args.messageId) as typeof row;
  } catch (err) {
    log.warn('cron-failure-notify: messages_in read failed', { sessionId: session.id, messageId: args.messageId, err });
    return;
  }
  if (!row || row.kind !== 'task') return;

  let destination: TaskDestination = {
    platformId: row.platform_id,
    channelType: row.channel_type,
    threadId: row.thread_id,
  };
  if (!destination.platformId || !destination.channelType) {
    const fallback = readSessionRoutingFallback(inDb);
    destination = {
      platformId: destination.platformId ?? fallback.platformId,
      channelType: destination.channelType ?? fallback.channelType,
      threadId: destination.threadId ?? fallback.threadId,
    };
  }
  if (!destination.platformId || !destination.channelType) {
    log.warn('cron-failure-notify: no resolvable destination, skipping receipt', {
      sessionId: session.id,
      messageId: args.messageId,
    });
    recordEvent({
      severity: 'warn',
      summary: `Task failure notice undeliverable: ${args.messageId}`,
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      detail: {
        kind: 'schedule.failure-receipt-undeliverable',
        messageId: args.messageId,
        failureReason: args.reason,
        receiptError: 'no-resolvable-destination',
        tries: args.tries,
      },
    });
    return;
  }

  let taskName: string = noticeCopy.scheduledFailure.fallbackName;
  try {
    taskName = taskDisplayName(JSON.parse(row.content) as Record<string, unknown>);
  } catch {}

  const category = classifyCronFailure({ reason: args.reason, sdkErrorClassification: getRecentSdkError(session.id) });
  const notice = buildCronFailureReceipt({ category, tries: args.tries, taskName, recurring: !!row.recurrence });

  write(session.agent_group_id, session.id, {
    id: newId('cron-fail'),
    kind: 'chat',
    platformId: destination.platformId,
    channelType: destination.channelType,
    threadId: destination.threadId,
    content: JSON.stringify(notice),
  });

  log.info('Cron failure receipt delivered', { sessionId: session.id, messageId: args.messageId, category });
}
