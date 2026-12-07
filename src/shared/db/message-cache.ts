import { getDb } from './connection.js';

export interface CachedMessageKey {
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
  platform_message_id: string;
}

export interface CachedMessage extends CachedMessageKey {
  sender: string | null;
  text: string | null;
  direction: 'inbound' | 'outbound';
  timestamp: string;
}

export function upsertCachedMessage(row: CachedMessage): void {
  const db = getDb();

  db.transaction(() => {
    const updated = db
      .prepare(
        `UPDATE message_cache
            SET sender = @sender,
                text = @text,
                direction = @direction,
                timestamp = @timestamp
          WHERE channel_type = @channel_type
            AND platform_id = @platform_id
            AND (
              (thread_id IS NULL AND @thread_id IS NULL)
              OR thread_id = @thread_id
            )
            AND platform_message_id = @platform_message_id`,
      )
      .run(row);
    if (updated.changes > 0) return;

    db.prepare(
      `INSERT INTO message_cache (
         channel_type, platform_id, thread_id, platform_message_id,
         sender, text, direction, timestamp
       )
       VALUES (
         @channel_type, @platform_id, @thread_id, @platform_message_id,
         @sender, @text, @direction, @timestamp
       )
       ON CONFLICT(channel_type, platform_id, thread_id, platform_message_id) DO UPDATE SET
         sender = excluded.sender,
         text = excluded.text,
         direction = excluded.direction,
         timestamp = excluded.timestamp`,
    ).run(row);
  })();
}

export function getCachedMessage(key: CachedMessageKey): CachedMessage | null {
  const row = getDb()
    .prepare(
      `SELECT channel_type, platform_id, thread_id, platform_message_id, sender, text, direction, timestamp
       FROM message_cache
        WHERE channel_type = @channel_type
          AND platform_id = @platform_id
          AND (
            (thread_id IS NULL AND @thread_id IS NULL)
            OR thread_id = @thread_id
          )
          AND platform_message_id = @platform_message_id`,
    )
    .get(key) as CachedMessage | undefined;

  return row ?? null;
}
