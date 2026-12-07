import { getDb } from './connection.js';

export function upsertTopicTitle(threadId: string, title: string): void {
  getDb()
    .prepare(
      `INSERT INTO telegram_topic_titles (thread_id, title, updated_at)
       VALUES (@thread_id, @title, @updated_at)
       ON CONFLICT(thread_id) DO UPDATE SET
         title = excluded.title,
         updated_at = excluded.updated_at`,
    )
    .run({ thread_id: threadId, title, updated_at: new Date().toISOString() });
}

export function getTopicTitle(threadId: string | null | undefined): string | undefined {
  if (!threadId) return undefined;
  const row = getDb().prepare('SELECT title FROM telegram_topic_titles WHERE thread_id = ?').get(threadId) as
    { title: string } | undefined;
  return row?.title;
}

export function getAllTopicTitles(): Map<string, string> {
  try {
    const rows = getDb().prepare('SELECT thread_id, title FROM telegram_topic_titles').all() as Array<{
      thread_id: string;
      title: string;
    }>;
    return new Map(rows.map((r) => [r.thread_id, r.title]));
  } catch {
    return new Map();
  }
}
