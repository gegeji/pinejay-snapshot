import type Database from 'better-sqlite3';

import { log } from '../../shared/log.js';
import { resolveBackendSession, writeOutboundDirect } from '../../core/session/session-manager.js';
import { resolveFeedDigestTarget } from './delivery-bridge.js';

const FEED_INTEL_AGENT_GROUP_ID = 'feed_intel';
const ALERT_KIND = 'feed-dead-alert';
const ERROR_TEXT_LIMIT = 240;

interface DeadAlertSourceRow {
  id: number;
  kind: string;
  identifier: string;
  display_name: string | null;
}

interface DeadAlertStateRow {
  consecutive_fails: number | null;
  last_fetch_error: string | null;
  last_fetch_at: string | null;
}

export interface NotifyDeadSourceDeps {
  resolveTarget?: () => { channel_type: string; platform_id: string; thread_id: string | null };
  resolveSessionId?: () => string;
  writeOutbound?: typeof writeOutboundDirect;
  now?: Date;
}

export function notifyDeadSource(feedDb: Database.Database, sourceId: number, deps: NotifyDeadSourceDeps = {}): void {
  const source = feedDb
    .prepare(`SELECT id, kind, identifier, display_name FROM feed_sources WHERE id = ?`)
    .get(sourceId) as DeadAlertSourceRow | undefined;
  if (!source) {
    log.warn('Dead-source alert skipped: source row missing', { source_id: sourceId });
    return;
  }
  const state = feedDb
    .prepare(`SELECT consecutive_fails, last_fetch_error, last_fetch_at FROM feed_state WHERE source_id = ?`)
    .get(sourceId) as DeadAlertStateRow | undefined;

  const text = renderDeadAlertText(source, state);

  let target;
  try {
    target = (deps.resolveTarget ?? (() => resolveFeedDigestTarget()))();
  } catch (err) {
    log.warn('Dead-source alert could not resolve digest target', { source_id: sourceId, err });
    return;
  }

  let sessionId;
  try {
    sessionId = deps.resolveSessionId
      ? deps.resolveSessionId()
      : resolveBackendSession(FEED_INTEL_AGENT_GROUP_ID).session.id;
  } catch (err) {
    log.warn('Dead-source alert could not resolve feed_intel backend session', { source_id: sourceId, err });
    return;
  }

  const write = deps.writeOutbound ?? writeOutboundDirect;
  const stamp = (deps.now ?? new Date()).getTime();

  write(FEED_INTEL_AGENT_GROUP_ID, sessionId, {
    id: `${ALERT_KIND}-${source.id}-${stamp}`,
    kind: 'chat',
    platformId: target.platform_id,
    channelType: target.channel_type,
    threadId: target.thread_id,
    content: JSON.stringify({
      text,
      ...(target.channel_type === 'telegram' ? { inline_keyboard: deadSourceRetryKeyboard(source.id) } : {}),
    }),
  });

  log.info('Feed source dead alert emitted', {
    source_id: source.id,
    kind: source.kind,
    identifier: source.identifier,
  });
}

export function renderDeadAlertText(source: DeadAlertSourceRow, state: DeadAlertStateRow | undefined): string {
  const displayName = source.display_name?.trim() || source.identifier;
  const fails = state?.consecutive_fails ?? 0;
  const lastError = (state?.last_fetch_error ?? '').trim().slice(0, ERROR_TEXT_LIMIT);
  return [
    '⚠️ Feed 源进入 dead 状态',
    `类型：\`${source.kind}\``,
    `标识：\`${displayName}\``,
    `连续失败：${fails} 次`,
    `最后错误：${lastError || '(无)'}`,
    '',
    '系统会每 24h 自动重试一次，恢复后自动转回 ok。',
  ].join('\n');
}

export function deadSourceRetryKeyboard(sourceId: number) {
  return [[{ text: '立即重试', callback_data: `fr:${sourceId}` }]];
}
