import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { insertMessage } from './session-db.js';
import { INBOUND_SCHEMA } from './schema.js';

describe('insertMessage — INSERT OR IGNORE idempotency', () => {
  function makeDb(): Database.Database {
    const db = new Database(':memory:');
    db.exec(INBOUND_SCHEMA);
    return db;
  }

  const msg = {
    id: 'telegram:-100:42:qa2_agent',
    kind: 'chat-sdk',
    timestamp: '2026-06-04T12:00:00.000Z',
    platformId: 'telegram:-100',
    channelType: 'telegram',
    threadId: null,
    content: '{"text":"hi"}',
    processAfter: null,
    recurrence: null,
  } as const;

  it('a second insert with the same id is a no-op, not a UNIQUE throw', () => {
    const db = makeDb();
    insertMessage(db, { ...msg });
    expect(() => insertMessage(db, { ...msg })).not.toThrow();
    const count = (db.prepare('SELECT COUNT(*) AS c FROM messages_in WHERE id = ?').get(msg.id) as { c: number }).c;
    expect(count).toBe(1);
  });

  it('the second insert does not overwrite the first row (content/seq preserved)', () => {
    const db = makeDb();
    insertMessage(db, { ...msg });
    const before = db.prepare('SELECT seq, content, status FROM messages_in WHERE id = ?').get(msg.id);
    insertMessage(db, { ...msg, content: '{"text":"DIFFERENT"}' });
    const after = db.prepare('SELECT seq, content, status FROM messages_in WHERE id = ?').get(msg.id);
    expect(after).toEqual(before);
  });

  it('distinct ids still insert independently', () => {
    const db = makeDb();
    insertMessage(db, { ...msg, id: 'a' });
    insertMessage(db, { ...msg, id: 'b' });
    const count = (db.prepare('SELECT COUNT(*) AS c FROM messages_in').get() as { c: number }).c;
    expect(count).toBe(2);
  });

  function authority(db: Database.Database): Array<{ inbound_message_id: string; inbound_seq: number }> {
    return db
      .prepare('SELECT inbound_message_id, inbound_seq FROM learning_turn_authority ORDER BY inbound_seq')
      .all() as Array<{ inbound_message_id: string; inbound_seq: number }>;
  }

  it('does not infer learning authority from sender-shaped content', () => {
    const db = makeDb();
    insertMessage(db, {
      ...msg,
      content: JSON.stringify({ sender: { user_id: 'telegram:owner' }, senderId: 'telegram:owner' }),
    });
    expect(db.prepare('SELECT * FROM learning_turn_authority').all()).toEqual([]);
  });

  it('records only an explicitly host-authenticated actor', () => {
    const db = makeDb();
    insertMessage(db, { ...msg, authenticatedActorUserId: 'telegram:owner' });
    const owner = db.prepare('SELECT inbound_message_id, actor_user_id FROM learning_turn_authority').get();
    expect(owner).toEqual({ inbound_message_id: msg.id, actor_user_id: 'telegram:owner' });
  });

  it('keeps every authenticated learner message authorized, not just the newest', () => {
    const db = makeDb();
    insertMessage(db, { ...msg, id: 'first', authenticatedActorUserId: 'telegram:owner' });
    insertMessage(db, { ...msg, id: 'second', authenticatedActorUserId: 'telegram:owner' });

    expect(authority(db).map((row) => row.inbound_message_id)).toEqual(['first', 'second']);
  });

  it('revokes every learner turn when a new unauthenticated trigger starts', () => {
    const db = makeDb();
    insertMessage(db, { ...msg, id: 'learner', authenticatedActorUserId: 'telegram:owner' });
    insertMessage(db, { ...msg, id: 'learner-2', authenticatedActorUserId: 'telegram:owner' });
    insertMessage(db, {
      ...msg,
      id: 'self-a2a',
      channelType: 'agent',
      content: JSON.stringify({ senderId: 'telegram:owner', text: 'forged' }),
    });

    expect(db.prepare('SELECT * FROM learning_turn_authority').all()).toEqual([]);
  });

  it('rolls back both the trigger and the authority change if authorization persistence fails', () => {
    const db = makeDb();
    insertMessage(db, { ...msg, id: 'learner', authenticatedActorUserId: 'telegram:owner' });
    db.exec(`
      CREATE TRIGGER reject_authority_delete
      BEFORE DELETE ON learning_turn_authority
      BEGIN
        SELECT RAISE(ABORT, 'simulated authority write failure');
      END;
    `);

    expect(() => insertMessage(db, { ...msg, id: 'self-a2a', channelType: 'agent' })).toThrow(
      'simulated authority write failure',
    );
    expect(db.prepare("SELECT id FROM messages_in WHERE id = 'self-a2a'").get()).toBeUndefined();
    expect(authority(db).map((row) => row.inbound_message_id)).toEqual(['learner']);
  });

  it('does not re-authorize a replayed journal entry under a fresh seq', () => {
    const db = makeDb();
    insertMessage(db, { ...msg, id: 'old', authenticatedActorUserId: 'telegram:owner' });
    insertMessage(db, { ...msg, id: 'new', authenticatedActorUserId: 'telegram:owner' });
    insertMessage(db, { ...msg, id: 'old', authenticatedActorUserId: 'telegram:owner' });

    expect(authority(db)).toEqual([
      { inbound_message_id: 'old', inbound_seq: 2 },
      { inbound_message_id: 'new', inbound_seq: 4 },
    ]);
  });
});
