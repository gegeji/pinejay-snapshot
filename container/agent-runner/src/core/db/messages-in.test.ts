import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';

import {
  clearStaleProcessingAcks,
  closeSessionDb,
  getInboundDb,
  getOutboundDb,
  initTestSessionDb,
} from './connection.js';
import { getPendingMessages, markCompleted, markCrashed, markFailed, markProcessing } from './messages-in.js';

const TEST_DIR = '/tmp/nanoclaw-messages-in-test';

function writeInboundDb(dbPath: string, rows: Array<{ id: string; seq: number; text: string }>): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE messages_in (
      id             TEXT PRIMARY KEY,
      seq            INTEGER UNIQUE,
      kind           TEXT NOT NULL,
      timestamp      TEXT NOT NULL,
      status         TEXT DEFAULT 'pending',
      process_after  TEXT,
      recurrence     TEXT,
      series_id      TEXT,
      tries          INTEGER DEFAULT 0,
      trigger        INTEGER NOT NULL DEFAULT 1,
      platform_id    TEXT,
      channel_type   TEXT,
      thread_id      TEXT,
      content        TEXT NOT NULL
    );
  `);
  const insert = db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content)
     VALUES (?, ?, 'chat-sdk', '2026-05-02T14:52:46.000Z', 'pending', 1, ?)`,
  );
  for (const row of rows) insert.run(row.id, row.seq, JSON.stringify({ text: row.text }));
  db.close();
}

function writeOutboundDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE processing_ack (
      message_id     TEXT PRIMARY KEY,
      status         TEXT NOT NULL,
      status_changed TEXT NOT NULL,
      incarnation_id TEXT,
      crash_classification TEXT,
      crash_message  TEXT
    );
  `);
  db.close();
}

describe('getPendingMessages file visibility', () => {
  afterEach(() => {
    closeSessionDb();
    delete process.env.NANOCLAW_INBOUND_DB;
    delete process.env.NANOCLAW_OUTBOUND_DB;
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('reopens the inbound read connection so host-side file replacement is visible', () => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const inbound = path.join(TEST_DIR, 'inbound.db');
    const outbound = path.join(TEST_DIR, 'outbound.db');
    const replacement = path.join(TEST_DIR, 'inbound-next.db');
    writeInboundDb(inbound, []);
    writeOutboundDb(outbound);
    process.env.NANOCLAW_INBOUND_DB = inbound;
    process.env.NANOCLAW_OUTBOUND_DB = outbound;

    expect(getPendingMessages()).toEqual([]);

    writeInboundDb(replacement, [{ id: 'm-late', seq: 2, text: 'late but due' }]);
    fs.renameSync(replacement, inbound);

    expect(getPendingMessages().map((m) => m.id)).toEqual(['m-late']);
  });

  it('does not let other long-lived inbound readers make polling stale', () => {
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const inbound = path.join(TEST_DIR, 'inbound.db');
    const outbound = path.join(TEST_DIR, 'outbound.db');
    const replacement = path.join(TEST_DIR, 'inbound-next.db');
    writeInboundDb(inbound, []);
    writeOutboundDb(outbound);
    process.env.NANOCLAW_INBOUND_DB = inbound;
    process.env.NANOCLAW_OUTBOUND_DB = outbound;

    getInboundDb().prepare('SELECT COUNT(*) AS c FROM messages_in').get();

    writeInboundDb(replacement, [{ id: 'm-after-long-reader', seq: 2, text: 'visible despite old handle' }]);
    fs.renameSync(replacement, inbound);

    expect(getPendingMessages().map((m) => m.id)).toEqual(['m-after-long-reader']);
  });
});

describe('processing acknowledgements', () => {
  beforeEach(() => {
    process.env.NANOCLAW_CONTAINER_INCARNATION_ID = 'inc-test';
    initTestSessionDb();
  });

  afterEach(() => {
    delete process.env.NANOCLAW_CONTAINER_INCARNATION_ID;
    closeSessionDb();
  });

  function insertMessage(id: string, kind: string, content: object): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES (?, ?, datetime('now'), 'pending', ?)`,
      )
      .run(id, kind, JSON.stringify(content));
  }

  function insertHermesTask(id: string, content: object): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, series_id, content)
         VALUES (?, 'task', datetime('now'), 'pending', 'hermes-weekly-self-understanding', ?)`,
      )
      .run(id, JSON.stringify(content));
  }

  it('hides unprepared Hermes weekly task rows from the warm poll loop', () => {
    insertHermesTask('hermes-weekly-self-understanding', { prompt: 'seed', script: null });

    expect(getPendingMessages().map((m) => m.id)).toEqual([]);

    getInboundDb()
      .prepare('UPDATE messages_in SET content = ? WHERE id = ?')
      .run(
        JSON.stringify({
          prompt: 'Read prepared bundle',
          suppress_result_text: true,
          hermes_prepared_message_id: 'hermes-weekly-self-understanding',
          hermes_prepared_process_after: null,
          hermes_run_dir: '/tmp/hermes/run',
          hermes_bundle_path: '/tmp/hermes/run/weekly-bundle.md',
        }),
        'hermes-weekly-self-understanding',
      );

    expect(getPendingMessages().map((m) => m.id)).toEqual(['hermes-weekly-self-understanding']);
  });

  it('hides Hermes rows carrying prepared metadata copied from another recurrence row', () => {
    insertHermesTask('hermes-weekly-self-understanding-next', {
      prompt: 'Read old prepared bundle',
      suppress_result_text: true,
      hermes_prepared_message_id: 'hermes-weekly-self-understanding-first',
      hermes_prepared_process_after: '2026-05-09T09:00:00.000Z',
      hermes_run_dir: '/tmp/hermes/old-run',
      hermes_bundle_path: '/tmp/hermes/old-run/weekly-bundle.md',
    });

    expect(getPendingMessages().map((m) => m.id)).toEqual([]);
  });

  it('records the current incarnation when marking a message processing', () => {
    insertMessage('msg-1', 'user', { text: 'hello' });

    markProcessing(['msg-1']);

    expect(
      getOutboundDb()
        .prepare('SELECT message_id, status, incarnation_id FROM processing_ack WHERE message_id = ?')
        .get('msg-1'),
    ).toEqual({
      message_id: 'msg-1',
      status: 'processing',
      incarnation_id: 'inc-test',
    });
  });

  it('records the current incarnation when marking a message completed', () => {
    insertMessage('msg-1', 'user', { text: 'hello' });

    markCompleted(['msg-1']);

    expect(
      getOutboundDb()
        .prepare('SELECT message_id, status, incarnation_id FROM processing_ack WHERE message_id = ?')
        .get('msg-1'),
    ).toEqual({
      message_id: 'msg-1',
      status: 'completed',
      incarnation_id: 'inc-test',
    });
  });

  it('records the current incarnation when marking a message failed', () => {
    insertMessage('msg-1', 'user', { text: 'hello' });

    markFailed('msg-1');

    expect(
      getOutboundDb()
        .prepare('SELECT message_id, status, incarnation_id FROM processing_ack WHERE message_id = ?')
        .get('msg-1'),
    ).toEqual({
      message_id: 'msg-1',
      status: 'failed',
      incarnation_id: 'inc-test',
    });
  });

  it('records the current incarnation when marking a message crashed', () => {
    insertMessage('msg-1', 'user', { text: 'hello' });

    markCrashed(['msg-1']);

    expect(
      getOutboundDb()
        .prepare('SELECT message_id, status, incarnation_id FROM processing_ack WHERE message_id = ?')
        .get('msg-1'),
    ).toEqual({
      message_id: 'msg-1',
      status: 'crashed',
      incarnation_id: 'inc-test',
    });
  });

  it('stamps the upstream cause on a crashed ack so the host can pick a retry budget', () => {
    insertMessage('msg-up', 'user', { text: 'hello' });

    markCrashed(['msg-up'], {
      classification: 'capacity',
      message: 'Selected model is at capacity. Please try a different model.',
    });

    expect(
      getOutboundDb()
        .prepare('SELECT status, crash_classification, crash_message FROM processing_ack WHERE message_id = ?')
        .get('msg-up'),
    ).toEqual({
      status: 'crashed',
      crash_classification: 'capacity',
      crash_message: 'Selected model is at capacity. Please try a different model.',
    });
  });

  it('leaves the upstream cause null when the crash was not attributable to the provider', () => {
    insertMessage('msg-own', 'user', { text: 'hello' });

    markCrashed(['msg-own']);

    expect(
      getOutboundDb()
        .prepare('SELECT status, crash_classification, crash_message FROM processing_ack WHERE message_id = ?')
        .get('msg-own'),
    ).toEqual({ status: 'crashed', crash_classification: null, crash_message: null });
  });

  it('clears a previous crash stamp when the same id is re-acked', () => {
    insertMessage('msg-reack', 'user', { text: 'hello' });

    markCrashed(['msg-reack'], { classification: 'network', message: 'API Error: Connection refused' });
    markCompleted(['msg-reack']);

    expect(
      getOutboundDb()
        .prepare('SELECT status, crash_classification, crash_message FROM processing_ack WHERE message_id = ?')
        .get('msg-reack'),
    ).toEqual({ status: 'completed', crash_classification: null, crash_message: null });
  });

  it('hides a crashed row from the SAME live container (no hot re-poll loop)', () => {
    insertMessage('cron-1', 'task', { prompt: 'daily_assemble', suppress_result_text: true });
    markProcessing(['cron-1']);
    markCrashed(['cron-1']);

    expect(getPendingMessages().map((m) => m.id)).toEqual([]);
  });

  it('hides a failed row from the SAME live container', () => {
    insertMessage('cron-2', 'task', { prompt: 'digest', suppress_result_text: true });
    markProcessing(['cron-2']);
    markFailed('cron-2');

    expect(getPendingMessages().map((m) => m.id)).toEqual([]);
  });

  it('keeps a completed row hidden from the next poll (success idempotent)', () => {
    insertMessage('done-1', 'chat', { text: 'hi' });
    markProcessing(['done-1']);
    markCompleted(['done-1']);

    expect(getPendingMessages().map((m) => m.id)).toEqual([]);
  });

  it('keeps an in-flight processing row hidden (no double-process)', () => {
    insertMessage('busy-1', 'chat', { text: 'hi' });
    markProcessing(['busy-1']);

    expect(getPendingMessages().map((m) => m.id)).toEqual([]);
  });

  it('clearStaleProcessingAcks clears processing/failed/crashed but keeps completed', () => {
    insertMessage('p', 'chat', { text: 'p' });
    insertMessage('f', 'chat', { text: 'f' });
    insertMessage('c', 'chat', { text: 'c' });
    insertMessage('d', 'chat', { text: 'd' });
    markProcessing(['p']);
    markFailed('f');
    markCrashed(['c']);
    markCompleted(['d']);

    clearStaleProcessingAcks();

    const remaining = getOutboundDb()
      .prepare('SELECT message_id, status FROM processing_ack ORDER BY message_id')
      .all() as Array<{ message_id: string; status: string }>;
    expect(remaining).toEqual([{ message_id: 'd', status: 'completed' }]);
  });

  it('re-exposes a crashed row after a respawn-time clearStaleProcessingAcks', () => {
    insertMessage('cron-3', 'task', { prompt: 'daily_assemble', suppress_result_text: true });
    markProcessing(['cron-3']);
    markCrashed(['cron-3']);
    expect(getPendingMessages().map((m) => m.id)).toEqual([]);

    clearStaleProcessingAcks();

    expect(getPendingMessages().map((m) => m.id)).toEqual(['cron-3']);
  });
});

describe('getPendingMessages batch window', () => {
  beforeEach(() => {
    process.env.NANOCLAW_CONTAINER_INCARNATION_ID = 'inc-window';
    initTestSessionDb();
  });

  afterEach(() => {
    delete process.env.NANOCLAW_CONTAINER_INCARNATION_ID;
    closeSessionDb();
  });

  function insertSeq(seq: number): string {
    const id = `w-${seq}`;
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, content)
         VALUES (?, ?, 'chat', datetime('now'), 'pending', ?)`,
      )
      .run(id, seq, JSON.stringify({ text: `m${seq}` }));
    return id;
  }

  function insertUnpreparedHermes(id: string, seq: number): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, series_id, content)
         VALUES (?, ?, 'task', datetime('now'), 'pending', 'hermes-weekly-self-understanding', ?)`,
      )
      .run(id, seq, JSON.stringify({ prompt: 'seed', script: null }));
  }

  it('still caps the batch at maxMessagesPerPrompt, newest rows first', () => {
    for (let seq = 1; seq <= 15; seq++) insertSeq(seq);
    expect(getPendingMessages().map((m) => m.seq)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });

  it('does not let acked-but-unsynced rows hide older pending work', () => {
    for (let seq = 1; seq <= 12; seq++) insertSeq(seq);
    markCompleted(Array.from({ length: 10 }, (_, i) => `w-${i + 3}`));

    expect(getPendingMessages().map((m) => m.seq)).toEqual([1, 2]);
  });

  function outboundSqlDuring(run: () => void): string[] {
    const db = getOutboundDb() as unknown as { prepare: (sql: string) => unknown };
    const original = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => {
      seen.push(sql);
      return original(sql);
    };
    try {
      run();
    } finally {
      delete (db as { prepare?: unknown }).prepare;
    }
    return seen;
  }

  it('does not read processing_ack at all when nothing is pending', () => {
    const sql = outboundSqlDuring(() => {
      expect(getPendingMessages()).toEqual([]);
    });
    expect(sql.filter((text) => text.includes('processing_ack'))).toEqual([]);
  });

  it('probes processing_ack by message id rather than reading every ack row', () => {
    insertSeq(1);
    markCompleted(['w-1']);
    insertSeq(2);

    const sql = outboundSqlDuring(() => {
      expect(getPendingMessages().map((m) => m.seq)).toEqual([2]);
    });
    const ackQueries = sql.filter((text) => text.includes('processing_ack'));
    expect(ackQueries).toHaveLength(1);
    expect(ackQueries[0]).toContain('message_id IN');
  });

  it('does not let a permanently hidden row consume a batch slot', () => {
    for (let seq = 1; seq <= 10; seq++) insertSeq(seq);
    insertUnpreparedHermes('hermes-weekly-self-understanding', 11);

    expect(getPendingMessages().map((m) => m.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});
