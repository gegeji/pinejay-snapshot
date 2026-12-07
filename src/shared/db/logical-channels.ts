import type { LogicalChannel, LogicalChannelBinding } from '../types.js';
import { getDb, hasTable } from './connection.js';

export function createLogicalChannel(channel: LogicalChannel): void {
  getDb()
    .prepare(
      `INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at)
       VALUES (@id, @name, @kind, @agent_group_id, @created_at)`,
    )
    .run(channel);
}

export function upsertLogicalChannel(channel: LogicalChannel): void {
  getDb()
    .prepare(
      `INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at)
       VALUES (@id, @name, @kind, @agent_group_id, @created_at)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         kind = excluded.kind,
         agent_group_id = excluded.agent_group_id`,
    )
    .run(channel);
}

export function getLogicalChannel(id: string): LogicalChannel | undefined {
  return getDb().prepare('SELECT * FROM logical_channels WHERE id = ?').get(id) as LogicalChannel | undefined;
}

export function getAllLogicalChannels(): LogicalChannel[] {
  return getDb().prepare('SELECT * FROM logical_channels ORDER BY name, id').all() as LogicalChannel[];
}

export function createLogicalChannelBinding(binding: LogicalChannelBinding): void {
  getDb()
    .prepare(
      `INSERT INTO logical_channel_bindings (
         id, logical_channel_id, channel_type, platform_id, thread_id, role, created_at
       )
       VALUES (
         @id, @logical_channel_id, @channel_type, @platform_id, @thread_id, @role, @created_at
       )`,
    )
    .run(binding);
}

export function upsertLogicalChannelBinding(binding: LogicalChannelBinding): void {
  const existing = getLogicalChannelBinding(binding.channel_type, binding.platform_id, binding.thread_id);
  if (existing) {
    getDb()
      .prepare(
        `UPDATE logical_channel_bindings
            SET logical_channel_id = @logical_channel_id,
                role = @role
          WHERE id = @id`,
      )
      .run({
        id: existing.id,
        logical_channel_id: binding.logical_channel_id,
        role: binding.role,
      });
    return;
  }

  createLogicalChannelBinding(binding);
}

export function getLogicalChannelBinding(
  channelType: string,
  platformId: string,
  threadId: string | null,
): LogicalChannelBinding | undefined {
  if (threadId === null) {
    return getDb()
      .prepare(
        `SELECT * FROM logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id IS NULL`,
      )
      .get(channelType, platformId) as LogicalChannelBinding | undefined;
  }
  return getDb()
    .prepare(
      `SELECT * FROM logical_channel_bindings
        WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
    )
    .get(channelType, platformId, threadId) as LogicalChannelBinding | undefined;
}

export function deleteLogicalChannelBindingForEndpoint(
  channelType: string,
  platformId: string,
  threadId: string | null,
): boolean {
  const result =
    threadId === null
      ? getDb()
          .prepare(
            `DELETE FROM logical_channel_bindings
              WHERE channel_type = ? AND platform_id = ? AND thread_id IS NULL`,
          )
          .run(channelType, platformId)
      : getDb()
          .prepare(
            `DELETE FROM logical_channel_bindings
              WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
          )
          .run(channelType, platformId, threadId);
  return result.changes > 0;
}

export function getPrimaryLogicalChannelBinding(logicalChannelId: string): LogicalChannelBinding | undefined {
  return getDb()
    .prepare(
      `SELECT *
         FROM logical_channel_bindings
        WHERE logical_channel_id = ?
          AND role = 'primary'
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(logicalChannelId) as LogicalChannelBinding | undefined;
}

export function logicalChannelHasDifferentTelegramTopicBinding(
  logicalChannelId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
): boolean {
  if (channelType !== 'telegram' || threadId === null) return false;
  const row = getDb()
    .prepare(
      `SELECT 1 AS found
         FROM logical_channel_bindings
        WHERE logical_channel_id = ?
          AND channel_type = 'telegram'
          AND platform_id = ?
          AND thread_id IS NOT NULL
          AND thread_id != ?
        LIMIT 1`,
    )
    .get(logicalChannelId, platformId, threadId) as { found: number } | undefined;
  return row !== undefined;
}

export function hasLogicalChannelBindingsForEndpoint(channelType: string, platformId: string): boolean {
  const row = getDb()
    .prepare(
      `SELECT 1 AS found FROM logical_channel_bindings
        WHERE channel_type = ? AND platform_id = ?
        LIMIT 1`,
    )
    .get(channelType, platformId) as { found: number } | undefined;
  return row !== undefined;
}

export function getLogicalChannelForBinding(
  channelType: string,
  platformId: string,
  threadId: string | null,
): { binding: LogicalChannelBinding; channel: LogicalChannel } | undefined {
  const binding = getLogicalChannelBinding(channelType, platformId, threadId);
  if (!binding) return undefined;
  const channel = getLogicalChannel(binding.logical_channel_id);
  if (!channel) return undefined;
  return { binding, channel };
}

export function getPrivateChatBinding(
  logicalChannelId: string,
  agentGroupId: string,
): { binding: LogicalChannelBinding; messagingGroupId: string } | undefined {
  const acl = hasTable(getDb(), 'agent_destinations')
    ? `AND EXISTS (SELECT 1 FROM agent_destinations d
                    WHERE d.agent_group_id = @agentGroupId AND d.target_type = 'channel' AND d.target_id = m.id)`
    : '';
  const row = getDb()
    .prepare(
      `SELECT b.*, m.id AS messaging_group_id
         FROM logical_channel_bindings b
         JOIN messaging_groups m ON m.channel_type = b.channel_type AND m.platform_id = b.platform_id
        WHERE b.logical_channel_id = @logicalChannelId AND m.is_group = 0 ${acl}
        ORDER BY b.created_at DESC, b.id DESC
        LIMIT 1`,
    )
    .get({ logicalChannelId, agentGroupId }) as (LogicalChannelBinding & { messaging_group_id: string }) | undefined;
  if (!row) return undefined;
  const { messaging_group_id, ...binding } = row;
  return { binding, messagingGroupId: messaging_group_id };
}
