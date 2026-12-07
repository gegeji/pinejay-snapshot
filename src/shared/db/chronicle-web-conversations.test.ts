import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  createConversation,
  getConversation,
  listConversations,
  touchConversation,
  type ChronicleWebConversation,
} from './chronicle-web-conversations.js';

function freshDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE chronicle_web_conversations (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL
    );
  `);
  return db;
}

describe('chronicle-web-conversations', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = freshDb();
  });

  it('creates and reads a conversation', () => {
    createConversation(db, { threadId: 'conv-1', title: null, now: '2026-05-30T10:00:00.000Z' });
    const row = getConversation(db, 'conv-1');
    expect(row).toMatchObject({ thread_id: 'conv-1', title: null });
    expect(row?.created_at).toBe('2026-05-30T10:00:00.000Z');
  });

  it('lists conversations newest-active first', () => {
    createConversation(db, { threadId: 'a', title: 'A', now: '2026-05-30T10:00:00.000Z' });
    createConversation(db, { threadId: 'b', title: 'B', now: '2026-05-30T11:00:00.000Z' });
    const rows: ChronicleWebConversation[] = listConversations(db);
    expect(rows.map((r) => r.thread_id)).toEqual(['b', 'a']);
  });

  it('touch updates last_active_at and fills empty title once', () => {
    createConversation(db, { threadId: 'a', title: null, now: '2026-05-30T10:00:00.000Z' });
    touchConversation(db, { threadId: 'a', now: '2026-05-30T12:00:00.000Z', titleIfEmpty: '本月事件分布' });
    const row = getConversation(db, 'a');
    expect(row?.last_active_at).toBe('2026-05-30T12:00:00.000Z');
    expect(row?.title).toBe('本月事件分布');

    touchConversation(db, { threadId: 'a', now: '2026-05-30T13:00:00.000Z', titleIfEmpty: '别的问题' });
    expect(getConversation(db, 'a')?.title).toBe('本月事件分布');
  });
});
