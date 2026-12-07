import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { chatTurnsOf, processingTasksOf, proactiveSendsSinceOf, repliesOf, replyCountOf } from './session-queries.js';

function inboundDb(rows: Array<[string, string, string, string]>): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE messages_in (id TEXT PRIMARY KEY, kind TEXT, timestamp TEXT, content TEXT, status TEXT,
    series_id TEXT, recurrence TEXT)`);
  for (const [id, kind, timestamp, content] of rows) {
    db.prepare('INSERT INTO messages_in (id, kind, timestamp, content) VALUES (?,?,?,?)').run(
      id,
      kind,
      timestamp,
      content,
    );
  }
  return db;
}

function outboundDb(rows: Array<[string, string, string, string]>, processing: string[] = []): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE messages_out (id TEXT PRIMARY KEY, kind TEXT, timestamp TEXT, content TEXT);
    CREATE TABLE processing_ack (message_id TEXT PRIMARY KEY, status TEXT)`);
  for (const row of rows) db.prepare('INSERT INTO messages_out VALUES (?,?,?,?)').run(...row);
  for (const id of processing) db.prepare(`INSERT INTO processing_ack VALUES (?, 'processing')`).run(id);
  db.prepare(`INSERT INTO processing_ack VALUES ('done-1', 'completed')`).run();
  return db;
}

describe('chatTurnsOf', () => {
  it('merges inbound and outbound chat text by timestamp and skips other kinds', () => {
    const inbound = inboundDb([
      ['m1', 'chat', '2026-05-30T10:00:00.000Z', JSON.stringify({ text: '本月有哪些事件？' })],
      ['t1', 'task', '2026-05-30T09:00:00.000Z', JSON.stringify({ prompt: 'internal' })],
    ]);
    const outbound = outboundDb([['o1', 'chat', '2026-05-30T10:00:05.000Z', JSON.stringify({ text: '共 3 件。' })]]);
    expect(chatTurnsOf(inbound, outbound)).toEqual([
      { role: 'user', text: '本月有哪些事件？', timestamp: '2026-05-30T10:00:00.000Z' },
      { role: 'assistant', text: '共 3 件。', timestamp: '2026-05-30T10:00:05.000Z' },
    ]);
  });

  it('skips malformed content and a database that does not exist', () => {
    const inbound = inboundDb([['bad', 'chat', '2026-05-30T10:00:00.000Z', '{not json']]);
    expect(chatTurnsOf(inbound, null)).toEqual([]);
    expect(chatTurnsOf(null, null)).toEqual([]);
  });
});

describe('processingTasksOf', () => {
  it('returns the task rows still acknowledged as processing', () => {
    const inbound = inboundDb([
      ['task-a', 'task', 't', '{"prompt":"a"}'],
      ['chat-b', 'chat', 't', '{"text":"b"}'],
      ['done-1', 'task', 't', '{"prompt":"done"}'],
    ]);
    const outbound = outboundDb([], ['task-a', 'chat-b', 'gone']);
    expect(processingTasksOf(inbound, outbound)).toEqual([
      { id: 'task-a', seriesId: null, status: 'pending', recurrence: null, content: '{"prompt":"a"}' },
    ]);
  });
});

describe('replyCountOf', () => {
  it('counts the chat messages answering one row, not edits, reactions or system actions', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE messages_out (id TEXT PRIMARY KEY, kind TEXT, in_reply_to TEXT, content TEXT)');
    const add = db.prepare('INSERT INTO messages_out VALUES (?,?,?,?)');
    add.run('o1', 'chat', 'task-1', JSON.stringify({ text: 'one' }));
    add.run('o2', 'chat', 'task-1', JSON.stringify({ text: 'two', body: 'two', basis: 'checked' }));
    add.run('o3', 'chat', 'task-1', JSON.stringify({ operation: 'edit', messageId: 'x', text: 'one, edited' }));
    add.run('o4', 'system', 'task-1', JSON.stringify({ action: 'schedule_task' }));
    add.run('o5', 'chat', 'task-2', JSON.stringify({ text: 'other' }));
    expect(replyCountOf(db, 'task-1')).toBe(2);
    expect(replyCountOf(db, 'task-3')).toBe(0);
  });
});

describe('repliesOf', () => {
  it('lists the chat messages answering one row in order, without edits', () => {
    const db = new Database(':memory:');
    db.exec(
      'CREATE TABLE messages_out (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, timestamp TEXT, in_reply_to TEXT, content TEXT)',
    );
    const add = db.prepare('INSERT INTO messages_out VALUES (?,?,?,?,?,?)');
    add.run('o2', 3, 'chat', 't2', 'task-1', '{"text":"second"}');
    add.run('o1', 1, 'chat', 't1', 'task-1', '{"text":"first"}');
    add.run('o3', 5, 'chat', 't3', 'task-1', '{"operation":"edit","text":"x"}');
    expect(repliesOf(db, 'task-1')).toEqual([
      { id: 'o1', timestamp: 't1', content: '{"text":"first"}' },
      { id: 'o2', timestamp: 't2', content: '{"text":"second"}' },
    ]);
  });
});

describe('proactiveSendsSinceOf', () => {
  it('counts proactive replies and recorded proactive messages since the given time', () => {
    const inbound = new Database(':memory:');
    inbound.exec(
      'CREATE TABLE messages_in (id TEXT PRIMARY KEY, kind TEXT, timestamp TEXT, process_after TEXT, content TEXT)',
    );
    const addIn = inbound.prepare('INSERT INTO messages_in VALUES (?,?,?,?,?)');
    const since = '2026-11-18T16:00:00.000Z';
    addIn.run(
      'follow',
      'task',
      '2026-11-19T01:00:00.000Z',
      '2026-11-19T01:00:00.000Z',
      '{"prompt":"x","proactive":"follow-up"}',
    );
    addIn.run('remind', 'task', '2026-11-19T01:00:00.000Z', '2026-11-19T01:00:00.000Z', '{"prompt":"remind me"}');
    addIn.run('rec-1', 'chat', '2026-11-19T02:00:00.000Z', null, '{"text":"r","proactive_record":"mail-wake"}');
    addIn.run('rec-old', 'chat', '2026-11-18T10:00:00.000Z', null, '{"text":"r","proactive_record":"mail-wake"}');
    addIn.run('user', 'chat', '2026-11-19T02:00:00.000Z', null, '{"text":"hi"}');
    const outbound = new Database(':memory:');
    outbound.exec(
      'CREATE TABLE messages_out (id TEXT PRIMARY KEY, kind TEXT, timestamp TEXT, in_reply_to TEXT, content TEXT)',
    );
    const addOut = outbound.prepare('INSERT INTO messages_out VALUES (?,?,?,?,?)');
    addOut.run('o1', 'chat', '2026-11-19T01:01:00.000Z', 'follow', '{"text":"changed"}');
    addOut.run('o2', 'chat', '2026-11-19T01:02:00.000Z', 'remind', '{"text":"your reminder"}');
    addOut.run('o3', 'chat', '2026-11-19T01:03:00.000Z', 'follow', '{"operation":"edit","text":"x"}');
    expect(proactiveSendsSinceOf(inbound, outbound, since)).toBe(2);
    expect(proactiveSendsSinceOf(inbound, null, since)).toBe(1);
    expect(proactiveSendsSinceOf(null, null, since)).toBe(0);
  });
});
