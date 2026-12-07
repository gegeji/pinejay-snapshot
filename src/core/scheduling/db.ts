import type Database from 'better-sqlite3';

import { nextEvenSeq } from '../../shared/db/session-db.js';

export function insertTask(
  db: Database.Database,
  task: {
    id: string;
    processAfter: string;
    recurrence: string | null;
    platformId: string | null;
    channelType: string | null;
    threadId: string | null;
    content: string;
  },
): boolean {
  return (
    db
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, status, tries, process_after, recurrence, kind, platform_id, channel_type, thread_id, content, series_id)
         VALUES (@id, @seq, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'pending', 0, @processAfter, @recurrence, 'task', @platformId, @channelType, @threadId, @content, @id)
         ON CONFLICT DO NOTHING`,
      )
      .run({
        ...task,
        seq: nextEvenSeq(db),
      }).changes === 1
  );
}

export function cancelTask(db: Database.Database, taskId: string): number {
  const result = db
    .prepare(
      "UPDATE messages_in SET status = 'completed', recurrence = NULL WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status IN ('pending', 'paused')",
    )
    .run(taskId, taskId);
  return result.changes;
}

export function pauseTask(db: Database.Database, taskId: string): number {
  const result = db
    .prepare(
      "UPDATE messages_in SET status = 'paused' WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status = 'pending'",
    )
    .run(taskId, taskId);
  return result.changes;
}

export function resumeTask(db: Database.Database, taskId: string): number {
  const result = db
    .prepare(
      "UPDATE messages_in SET status = 'pending' WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status = 'paused'",
    )
    .run(taskId, taskId);
  return result.changes;
}

import type { TaskUpdate } from '../../shared/contracts/host-capabilities.js';

export type { TaskUpdate };

export function updateTask(db: Database.Database, taskId: string, update: TaskUpdate): number {
  const rows = db
    .prepare(
      "SELECT id, content FROM messages_in WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status IN ('pending', 'paused')",
    )
    .all(taskId, taskId) as Array<{ id: string; content: string }>;

  if (rows.length === 0) return 0;

  const setProcessAfter = update.processAfter !== undefined;
  const setRecurrence = update.recurrence !== undefined;
  const mergeContent = update.prompt !== undefined || update.script !== undefined;

  const sets: string[] = ['content = ?'];
  if (setProcessAfter) sets.push('process_after = ?');
  if (setRecurrence) sets.push('recurrence = ?');
  const updateStmt = db.prepare(`UPDATE messages_in SET ${sets.join(', ')} WHERE id = ?`);

  const tx = db.transaction(() => {
    for (const row of rows) {
      let content = row.content;
      if (mergeContent) {
        const parsed = JSON.parse(row.content) as Record<string, unknown>;
        if (update.prompt !== undefined) parsed.prompt = update.prompt;
        if (update.script !== undefined) parsed.script = update.script;
        content = JSON.stringify(parsed);
      }

      const params: unknown[] = [content];
      if (setProcessAfter) params.push(update.processAfter);
      if (setRecurrence) params.push(update.recurrence);
      params.push(row.id);

      updateStmt.run(...params);
    }
  });
  tx();
  return rows.length;
}

export interface RecurringMessage {
  id: string;
  kind: string;
  content: string;
  recurrence: string;
  process_after: string | null;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  series_id: string;
}

export function getCompletedRecurring(db: Database.Database): RecurringMessage[] {
  return db
    .prepare("SELECT * FROM messages_in WHERE status IN ('completed','failed') AND recurrence IS NOT NULL")
    .all() as RecurringMessage[];
}

export function insertRecurrence(
  db: Database.Database,
  msg: RecurringMessage,
  newId: string,
  nextRun: string | null,
): boolean {
  const result = db
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, platform_id, channel_type, thread_id, content, series_id)
       VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'pending', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
      newId,
      nextEvenSeq(db),
      msg.kind,
      nextRun,
      msg.recurrence,
      msg.platform_id,
      msg.channel_type,
      msg.thread_id,
      msg.content,
      msg.series_id,
    );
  return result.changes === 1;
}

export function clearRecurrence(db: Database.Database, messageId: string): void {
  db.prepare('UPDATE messages_in SET recurrence = NULL WHERE id = ?').run(messageId);
}
