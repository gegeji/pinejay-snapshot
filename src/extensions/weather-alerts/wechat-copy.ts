import { createHash } from 'node:crypto';
import { getDb, hasTable } from '../../shared/db/connection.js';
import { log } from '../../shared/log.js';
import { weatherHost } from './host.js';
import type { WeatherAlertMonitor } from './types.js';

export const WECHAT_MIRROR_SETTING = 'WEATHER_WECHAT_MIRROR';

export type WechatMirrorScope = 'digest' | 'alert';
type FailureReason = 'no-target' | 'multiple-targets' | 'send-failed';

let enabled = false;

export function configureWechatMirror(raw: string | undefined): void {
  enabled = ['on', 'true', 'yes', '1'].includes((raw ?? '').trim().toLowerCase());
}

export function wechatMirrorEnabled(): boolean {
  return enabled;
}

function ownerWechatChats(): Array<{ id: string; platformId: string }> {
  return getDb()
    .prepare(
      `SELECT mg.id AS id, mg.platform_id AS platformId
         FROM messaging_groups mg
         JOIN user_roles r ON r.user_id = mg.platform_id AND r.role = 'owner' AND r.agent_group_id IS NULL
        WHERE mg.channel_type = 'wechat' AND mg.is_group = 0
        ORDER BY mg.id`,
    )
    .all() as Array<{ id: string; platformId: string }>;
}

function ensureWechatDestination(agentGroupId: string, messagingGroupId: string): void {
  if (!hasTable(getDb(), 'agent_destinations')) return;
  const existing = getDb()
    .prepare(
      `SELECT 1 FROM agent_destinations WHERE agent_group_id = ? AND target_type = 'channel' AND target_id = ? LIMIT 1`,
    )
    .get(agentGroupId, messagingGroupId);
  if (existing) return;
  const suffix = createHash('sha256').update(messagingGroupId).digest('hex').slice(0, 10);
  getDb()
    .prepare(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, ?, 'channel', ?, ?)`,
    )
    .run(agentGroupId, `weather-wechat-${suffix}`, messagingGroupId, new Date().toISOString());
  log.info('Weather group may now send to the owner WeChat chat', { agentGroupId });
}

export function wechatMirrorId(sourceId: string, messagingGroupId: string): string {
  return (
    'weather-wechat-' +
    createHash('sha256')
      .update(sourceId + '\0wechat\0' + messagingGroupId)
      .digest('hex')
      .slice(0, 24)
  );
}

function recordFailure(
  monitor: WeatherAlertMonitor,
  scope: WechatMirrorScope,
  reason: FailureReason,
  error: string,
): void {
  try {
    weatherHost().recordEvent({
      severity: 'warn',
      summary: `Weather ${scope} copy to the owner WeChat chat was not sent: ${reason}`,
      agentGroupId: monitor.agent_group_id,
      detail: { kind: 'weather.wechat-mirror-failed', scope, reason, error },
    });
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (cause) {
    log.warn('Weather WeChat copy failure could not be recorded', {
      scope,
      reason,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

export function mirrorWeatherToWechat(
  monitor: WeatherAlertMonitor,
  message: {
    scope: WechatMirrorScope;
    sourceId: string;
    plainText: () => string;
    files: ReadonlyArray<{ filename: string; bytes: Buffer }>;
  },
): void {
  if (!enabled) return;
  const { scope } = message;
  try {
    const chats = ownerWechatChats();
    if (chats.length !== 1) {
      recordFailure(
        monitor,
        scope,
        chats.length === 0 ? 'no-target' : 'multiple-targets',
        chats.length === 0
          ? 'No private WeChat chat of the owner is registered.'
          : `${chats.length} private WeChat chats of the owner are registered; the target is not guessed.`,
      );
      return;
    }
    const [chat] = chats;
    const host = weatherHost();
    const sessionId = monitor.session_id;
    if (!sessionId) throw new Error('Weather monitor has no delivery session');
    const baseId = wechatMirrorId(message.sourceId, chat.id);
    const text = message.plainText();
    const parts = [
      ...(message.files.length
        ? [
            {
              id: `${baseId}-images`,
              content: { files: message.files.map((f) => f.filename) },
              files: message.files.map((file) => ({ filename: file.filename, data: file.bytes })),
            },
          ]
        : []),
      ...(text ? [{ id: `${baseId}-text`, content: { text }, files: [] }] : []),
    ];
    if (parts.length === 0) return;
    ensureWechatDestination(monitor.agent_group_id, chat.id);
    const errors: string[] = [];
    for (const part of parts) {
      try {
        if (host.messages.queued(monitor.agent_group_id, sessionId, part.id)) continue;
        host.messages.send(monitor.agent_group_id, sessionId, {
          id: part.id,
          kind: 'chat',
          platformId: chat.platformId,
          channelType: 'wechat',
          threadId: null,
          content: JSON.stringify(part.content),
          files: part.files,
        });
        // eslint-disable-next-line no-catch-all/no-catch-all
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (errors.length) {
      recordFailure(monitor, scope, 'send-failed', [...new Set(errors)].join('; '));
      return;
    }
    host.recordEvent({
      severity: 'info',
      summary: `Weather ${scope} copy queued for the owner WeChat chat`,
      agentGroupId: monitor.agent_group_id,
      detail: { kind: 'weather.wechat-mirror-queued', scope },
    });
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (error) {
    recordFailure(monitor, scope, 'send-failed', error instanceof Error ? error.message : String(error));
  }
}
