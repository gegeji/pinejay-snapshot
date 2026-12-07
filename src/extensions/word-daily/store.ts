import fs from 'node:fs';

import { getDb } from '../../shared/db/connection.js';

export type WordDailySource = 'ai' | 'eudic';

export interface WordDailyBatchRecord {
  date: string;
  targetChannelId: string;
  agentGroupId: string;
  sessionId: string;
  messageIds: readonly string[];
  queuedAt: string;
  items: readonly { key: string; source: WordDailySource }[];
}

export function batchExists(date: string): boolean {
  return getDb().prepare('SELECT 1 FROM word_daily_batches WHERE date = ?').get(date) !== undefined;
}

export function lastQueuedAtByKey(): Map<string, string> {
  const rows = getDb()
    .prepare(
      `SELECT i.item_key AS key, MAX(b.queued_at) AS queuedAt
         FROM word_daily_items i
         JOIN word_daily_batches b ON b.date = i.date
        GROUP BY i.item_key`,
    )
    .all() as { key: string; queuedAt: string }[];
  return new Map(rows.map((row) => [row.key, row.queuedAt]));
}

export function recordBatch(batch: WordDailyBatchRecord): boolean {
  const db = getDb();
  return db.transaction(() => {
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO word_daily_batches
           (date, origin, target_channel_id, agent_group_id, session_id, message_ids_json, item_count, queued_at)
         VALUES (?, 'queued', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        batch.date,
        batch.targetChannelId,
        batch.agentGroupId,
        batch.sessionId,
        JSON.stringify(batch.messageIds),
        batch.items.length,
        batch.queuedAt,
      );
    if (inserted.changes === 0) return false;
    insertItems(batch.date, batch.items);
    return true;
  })();
}

function insertItems(date: string, items: readonly { key: string; source: WordDailySource }[]): void {
  const insert = getDb().prepare('INSERT INTO word_daily_items (date, ordinal, item_key, source) VALUES (?, ?, ?, ?)');
  items.forEach((item, index) => insert.run(date, index + 1, item.key, item.source));
}

export type LegacyImportResult =
  | { status: 'imported'; batches: number; items: number }
  | { status: 'skipped'; reason: 'table-not-empty' | 'no-file' | 'unreadable' };

export function importLegacyPushHistory(filePath: string): LegacyImportResult {
  const db = getDb();
  if (db.prepare('SELECT 1 FROM word_daily_batches LIMIT 1').get() !== undefined) {
    return { status: 'skipped', reason: 'table-not-empty' };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'skipped', reason: 'no-file' };
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'skipped', reason: 'unreadable' };
  }
  const entries = (parsed as { items?: unknown } | null)?.items;
  if (!Array.isArray(entries)) return { status: 'skipped', reason: 'unreadable' };

  const byDate = new Map<string, { queuedAt: string; items: { key: string; source: WordDailySource }[] }>();
  for (const entry of entries) {
    const e = entry as Record<string, unknown>;
    if (typeof e.key !== 'string' || typeof e.date !== 'string' || typeof e.pushedAt !== 'string') continue;
    if (e.source !== 'ai' && e.source !== 'eudic') continue;
    const day = byDate.get(e.date) ?? { queuedAt: e.pushedAt, items: [] };
    if (e.pushedAt < day.queuedAt) day.queuedAt = e.pushedAt;
    day.items.push({ key: e.key, source: e.source });
    byDate.set(e.date, day);
  }

  let items = 0;
  db.transaction(() => {
    const insertBatch = db.prepare(
      `INSERT INTO word_daily_batches (date, origin, item_count, queued_at) VALUES (?, 'legacy-import', ?, ?)`,
    );
    for (const [date, day] of byDate) {
      insertBatch.run(date, day.items.length, day.queuedAt);
      insertItems(date, day.items);
      items += day.items.length;
    }
  })();
  return { status: 'imported', batches: byDate.size, items };
}
