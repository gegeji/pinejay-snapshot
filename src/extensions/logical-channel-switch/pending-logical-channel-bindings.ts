import { getDb } from '../../shared/db/connection.js';

export interface PendingLogicalChannelBinding {
  id: string;
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
  messaging_group_id: string;
  original_message: string;
  options_json: string;
  approver_user_id: string;
  created_at: string;
}

export function createPendingLogicalChannelBinding(row: PendingLogicalChannelBinding): void {
  getDb()
    .prepare(
      `INSERT INTO pending_logical_channel_bindings (
         id, channel_type, platform_id, thread_id, messaging_group_id,
         original_message, options_json, approver_user_id, created_at
       )
       VALUES (
         @id, @channel_type, @platform_id, @thread_id, @messaging_group_id,
         @original_message, @options_json, @approver_user_id, @created_at
       )`,
    )
    .run(row);
}

export function getPendingLogicalChannelBinding(id: string): PendingLogicalChannelBinding | undefined {
  return getDb().prepare('SELECT * FROM pending_logical_channel_bindings WHERE id = ?').get(id) as
    PendingLogicalChannelBinding | undefined;
}

export function hasInFlightLogicalChannelBinding(
  channelType: string,
  platformId: string,
  threadId: string | null,
): boolean {
  const row =
    threadId === null
      ? getDb()
          .prepare(
            `SELECT 1 AS x FROM pending_logical_channel_bindings
              WHERE channel_type = ? AND platform_id = ? AND thread_id IS NULL`,
          )
          .get(channelType, platformId)
      : getDb()
          .prepare(
            `SELECT 1 AS x FROM pending_logical_channel_bindings
              WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
          )
          .get(channelType, platformId, threadId);
  return row !== undefined;
}

export function deletePendingLogicalChannelBinding(id: string): void {
  getDb().prepare('DELETE FROM pending_logical_channel_bindings WHERE id = ?').run(id);
}

export function deletePendingLogicalChannelBindingsForEndpoint(
  channelType: string,
  platformId: string,
  threadId: string | null,
): void {
  if (threadId === null) {
    getDb()
      .prepare(
        `DELETE FROM pending_logical_channel_bindings
          WHERE channel_type = ? AND platform_id = ? AND thread_id IS NULL`,
      )
      .run(channelType, platformId);
    return;
  }
  getDb()
    .prepare(
      `DELETE FROM pending_logical_channel_bindings
        WHERE channel_type = ? AND platform_id = ? AND thread_id = ?`,
    )
    .run(channelType, platformId, threadId);
}
