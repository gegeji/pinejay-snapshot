import { getDb } from './connection.js';

export interface DeadDeliveryTargetRow {
  channel_type: string;
  platform_id: string;
  reason: string;
  marked_at: string;
}

export function markDeadTarget(channelType: string, platformId: string, reason: string): void {
  getDb()
    .prepare(
      `INSERT INTO dead_delivery_targets (channel_type, platform_id, reason, marked_at)
       VALUES (@channel_type, @platform_id, @reason, @marked_at)
       ON CONFLICT(channel_type, platform_id) DO UPDATE SET
         reason = excluded.reason,
         marked_at = excluded.marked_at`,
    )
    .run({ channel_type: channelType, platform_id: platformId, reason, marked_at: new Date().toISOString() });
}

export function isDeadTarget(channelType: string, platformId: string): boolean {
  const row = getDb()
    .prepare('SELECT 1 FROM dead_delivery_targets WHERE channel_type = ? AND platform_id = ? LIMIT 1')
    .get(channelType, platformId);
  return row !== undefined;
}

export function getDeadTarget(channelType: string, platformId: string): DeadDeliveryTargetRow | undefined {
  return getDb()
    .prepare('SELECT * FROM dead_delivery_targets WHERE channel_type = ? AND platform_id = ?')
    .get(channelType, platformId) as DeadDeliveryTargetRow | undefined;
}

export function claimDeadTargetProbe(channelType: string, platformId: string, cooldownMs: number): boolean {
  const row = getDeadTarget(channelType, platformId);
  if (!row) return false;
  const markedAtMs = Date.parse(row.marked_at);
  if (!Number.isFinite(markedAtMs) || Date.now() - markedAtMs < cooldownMs) return false;
  const result = getDb()
    .prepare(
      `UPDATE dead_delivery_targets SET marked_at = ?
        WHERE channel_type = ? AND platform_id = ? AND marked_at = ?`,
    )
    .run(new Date().toISOString(), channelType, platformId, row.marked_at);
  return result.changes === 1;
}

export function clearDeadTarget(channelType: string, platformId: string): void {
  getDb()
    .prepare('DELETE FROM dead_delivery_targets WHERE channel_type = ? AND platform_id = ?')
    .run(channelType, platformId);
}
