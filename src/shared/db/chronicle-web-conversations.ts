import type Database from 'better-sqlite3';

import { getDb } from './connection.js';

export interface ChronicleWebConversation {
  thread_id: string;
  title: string | null;
  created_at: string;
  last_active_at: string;
}

function resolve(db?: Database.Database): Database.Database {
  return db ?? getDb();
}

export function createConversation(
  db: Database.Database | undefined,
  input: { threadId: string; title: string | null; now: string },
): void {
  resolve(db)
    .prepare(
      `INSERT INTO chronicle_web_conversations (thread_id, title, created_at, last_active_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(input.threadId, input.title, input.now, input.now);
}

export function getConversation(
  db: Database.Database | undefined,
  threadId: string,
): ChronicleWebConversation | undefined {
  return resolve(db).prepare('SELECT * FROM chronicle_web_conversations WHERE thread_id = ?').get(threadId) as
    ChronicleWebConversation | undefined;
}

export function listConversations(db?: Database.Database): ChronicleWebConversation[] {
  return resolve(db)
    .prepare('SELECT * FROM chronicle_web_conversations ORDER BY last_active_at DESC')
    .all() as ChronicleWebConversation[];
}

export function touchConversation(
  db: Database.Database | undefined,
  input: { threadId: string; now: string; titleIfEmpty?: string },
): void {
  resolve(db)
    .prepare(
      `UPDATE chronicle_web_conversations
          SET last_active_at = ?,
              title = COALESCE(title, ?)
        WHERE thread_id = ?`,
    )
    .run(input.now, input.titleIfEmpty ?? null, input.threadId);
}
