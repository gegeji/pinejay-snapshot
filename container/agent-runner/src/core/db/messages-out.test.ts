import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { initTestSessionDb, closeSessionDb, getOutboundDb } from './connection.js';
import { setCurrentTurn, setNoCurrentTurn } from './current-turn.js';
import {
  writeMessageOut,
  writeMessageOutIdempotent,
  mintIdempotentOutboundId,
  getChatOutboundForInboundIds,
  getVisibleChatOutboundSince,
  getMaxOutboundSeq,
  hasVisibleOutboundSince,
  readInboundSeqHint,
} from './messages-out.js';
import { _setRuntimeEventsDirResolverForTests } from '../structured-events.js';

let defaultEventsDir: string;
beforeEach(() => {
  initTestSessionDb();
  defaultEventsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-message-events-'));
  _setRuntimeEventsDirResolverForTests(() => defaultEventsDir);
});

afterEach(() => {
  closeSessionDb();
  _setRuntimeEventsDirResolverForTests(null);
  fs.rmSync(defaultEventsDir, { recursive: true, force: true });
});

describe('writeMessageOut hook integration', () => {
  it('keeps the container CLI request and response contract on the shared writer', async () => {
    const { inbound } = initTestSessionDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-cli-transport-'));
    const inPath = path.join(dir, 'inbound.db');
    const outPath = path.join(dir, 'outbound.db');
    fs.writeFileSync(inPath, inbound.serialize());
    fs.writeFileSync(outPath, getOutboundDb().serialize());
    const child = Bun.spawn(
      [process.execPath, path.resolve(import.meta.dir, '../../shared/cli/ncl.ts'), 'groups', 'list', '--json'],
      {
        env: {
          ...process.env,
          NANOCLAW_INBOUND_DB: inPath,
          NANOCLAW_OUTBOUND_DB: outPath,
          NANOCLAW_RUNTIME_EVENTS_DIR: path.join(dir, 'events'),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const out = new Database(outPath);
    const incoming = new Database(inPath);
    out.exec('PRAGMA busy_timeout = 5000');
    incoming.exec('PRAGMA busy_timeout = 5000');
    try {
      let row: { id: string; seq: number; content: string } | null = null;
      const deadline = Date.now() + 2000;
      while (!row && Date.now() < deadline) {
        row = out.prepare("SELECT id,seq,content FROM messages_out WHERE kind='system'").get() as typeof row;
        if (!row) await Bun.sleep(10);
      }
      expect(row).not.toBeNull();
      expect(row!.seq % 2).toBe(1);
      expect(JSON.parse(row!.content).command).toBe('groups-list');
      incoming
        .prepare(
          "INSERT INTO messages_in (id,seq,kind,timestamp,status,content) VALUES ('response',2,'system',?,'pending',?)",
        )
        .run(
          new Date().toISOString(),
          JSON.stringify({ requestId: row!.id, frame: { id: row!.id, ok: true, data: { verified: true } } }),
        );
      const stdout = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, data: { verified: true } });
      expect(out.prepare("SELECT status FROM processing_ack WHERE message_id='response'").get()).toMatchObject({
        status: 'completed',
      });
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
      out.close();
      incoming.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still inserts when no task context is active (back-compat)', () => {
    const seq = writeMessageOut({
      id: 'msg-1',
      kind: 'chat',
      content: 'hello',
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: null,
      channel_type: 'telegram',
      thread_id: 't-1',
    });
    expect(seq).toBeGreaterThan(0);
    const row = getOutboundDb().prepare('SELECT id, kind, content FROM messages_out WHERE id = ?').get('msg-1') as
      { id: string; kind: string; content: string } | undefined;
    expect(row).toEqual({ id: 'msg-1', kind: 'chat', content: 'hello' });
  });

  it('writes an explicit UTC timestamp instead of a zone-less SQLite datetime', () => {
    writeMessageOut({
      id: 'msg-time',
      kind: 'chat',
      content: 'hello',
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: null,
      channel_type: 'telegram',
      thread_id: 't-1',
    });
    const row = getOutboundDb().prepare('SELECT timestamp FROM messages_out WHERE id = ?').get('msg-time') as {
      timestamp: string;
    };
    expect(row.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isNaN(Date.parse(row.timestamp))).toBe(false);
  });
});

describe('getVisibleChatOutboundSince', () => {
  function writeChat(id: string, text: string, kind = 'chat'): number {
    return writeMessageOut({
      id,
      kind,
      content: JSON.stringify({ text }),
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: 'telegram:-100:9',
    });
  }

  it('returns id+text of chat rows written after the high-water mark', () => {
    const since = getMaxOutboundSeq();
    writeChat('msg-a', '回复一');
    writeChat('msg-b', '回复二');

    const got = getVisibleChatOutboundSince(since);
    expect(got).toEqual([
      { id: 'msg-a', text: '回复一' },
      { id: 'msg-b', text: '回复二' },
    ]);
  });

  it('excludes rows at or before sinceSeq (only this-turn output counts)', () => {
    writeChat('msg-old', '上一轮');
    const since = getMaxOutboundSeq();
    writeChat('msg-new', '本轮');

    expect(getVisibleChatOutboundSince(since)).toEqual([{ id: 'msg-new', text: '本轮' }]);
  });

  it('excludes the poll loop’s own agent_error failure notices', () => {
    const since = getMaxOutboundSeq();
    writeMessageOut({
      id: 'msg-err',
      kind: 'chat',
      content: JSON.stringify({ text: '⚠️ 本轮未能生成回复', agent_error: true }),
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: 'telegram:-100:9',
    });
    writeChat('msg-real', '真回复');

    expect(getVisibleChatOutboundSince(since)).toEqual([{ id: 'msg-real', text: '真回复' }]);
  });

  it('excludes non-chat kinds (chronicle_command etc.) and unreadable content', () => {
    const since = getMaxOutboundSeq();
    writeChat('msg-cmd', '不该被当成回复', 'chronicle_command');
    writeMessageOut({
      id: 'msg-weird',
      kind: 'chat',
      content: 'not-json',
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: 'telegram:-100:9',
    });
    writeChat('msg-ok', '正常回复');

    expect(getVisibleChatOutboundSince(since)).toEqual([{ id: 'msg-ok', text: '正常回复' }]);
  });
});

describe('writeMessageOut transaction', () => {
  function write(id: string): number {
    return writeMessageOut({
      id,
      kind: 'chat',
      content: JSON.stringify({ text: id }),
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: null,
    });
  }

  it('rolls back a failed write and leaves the connection usable', () => {
    const first = write('msg-dup');
    expect(() => write('msg-dup')).toThrow();

    const after = write('msg-after');
    expect(after).toBeGreaterThan(first);
    expect(after % 2).toBe(1);
  });

  it('assigns strictly increasing odd seqs across writes', () => {
    const seqs = ['a', 'b', 'c'].map((id) => write(`msg-seq-${id}`));
    expect(seqs.every((n) => n % 2 === 1)).toBe(true);
    expect(seqs[1]).toBeGreaterThan(seqs[0]);
    expect(seqs[2]).toBeGreaterThan(seqs[1]);
    expect(new Set(seqs).size).toBe(3);
  });
});

describe('idempotent outbound writes', () => {
  const baseRow = {
    in_reply_to: 'in-1',
    kind: 'chat',
    platform_id: 'telegram:-100',
    channel_type: 'telegram',
    thread_id: 'telegram:-100:9',
    content: JSON.stringify({ text: '你好' }),
  };

  it('mints the same id for the same turn anchor + routing + content', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-1', inReplyTo: 'in-1' });
    const a = mintIdempotentOutboundId(baseRow);
    const b = mintIdempotentOutboundId(baseRow);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
    expect(a!.startsWith('msg-i')).toBe(true);
  });

  it('keeps the NUL-separated content-addressed hash stable', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', inReplyTo: 'in-1' });
    expect(mintIdempotentOutboundId(baseRow)).toBe('msg-i0cda02034cbc2b83a2217d27');
  });

  it('prefers a stable reply anchor over a replacement process turn id', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-first', inReplyTo: 'in-1' });
    const first = mintIdempotentOutboundId(baseRow);
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-replacement', inReplyTo: 'in-1' });
    const replay = mintIdempotentOutboundId(baseRow);
    expect(replay).toBe(first);
  });

  it('mints different ids across turns and across content', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-1', inReplyTo: 'in-1' });
    const a = mintIdempotentOutboundId(baseRow);
    const differentText = mintIdempotentOutboundId({ ...baseRow, content: JSON.stringify({ text: '别的' }) });
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-2', inReplyTo: 'in-2' });
    const laterTurn = mintIdempotentOutboundId(baseRow);
    expect(a).not.toBe(differentText);
    expect(a).not.toBe(laterTurn);
  });

  it('returns null with no turn anchor (no-turn context keeps random ids)', () => {
    setNoCurrentTurn('sess-1');
    expect(mintIdempotentOutboundId(baseRow)).toBeNull();
  });

  it('a replayed identical write dedups onto the existing row instead of inserting', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-1', inReplyTo: 'in-1' });
    const id = mintIdempotentOutboundId(baseRow)!;
    const first = writeMessageOutIdempotent({ ...baseRow, id });
    const replayed = writeMessageOutIdempotent({ ...baseRow, id: mintIdempotentOutboundId(baseRow)! });

    expect(first.deduped).toBe(false);
    expect(replayed.deduped).toBe(true);
    expect(replayed.seq).toBe(first.seq);
    const count = getOutboundDb().prepare('SELECT COUNT(*) AS n FROM messages_out WHERE id = ?').get(id) as {
      n: number;
    };
    expect(count.n).toBe(1);
  });

  it('leaves the connection usable after a dedup hit (transaction closed)', () => {
    setCurrentTurn({ classification: 'chat', sessionId: 'sess-1', turnId: 'turn-1', inReplyTo: 'in-1' });
    const id = mintIdempotentOutboundId(baseRow)!;
    writeMessageOutIdempotent({ ...baseRow, id });
    writeMessageOutIdempotent({ ...baseRow, id });
    const next = writeMessageOutIdempotent({ ...baseRow, content: JSON.stringify({ text: '后续' }), id: 'msg-next' });
    expect(next.deduped).toBe(false);
    expect(next.seq % 2).toBe(1);
  });
});

describe('getChatOutboundForInboundIds', () => {
  it('returns chat texts replying to the given inbound ids, skipping notices and other kinds', () => {
    writeMessageOut({ ...rowFor('in-a', 'msg-p1'), content: JSON.stringify({ text: '已发出的一半' }) });
    writeMessageOut({
      ...rowFor('in-a', 'msg-p2'),
      content: JSON.stringify({ text: 'err', agent_error: true }),
    });
    writeMessageOut({ ...rowFor('in-b', 'msg-p3'), kind: 'chronicle_command', content: JSON.stringify({ text: 'x' }) });
    writeMessageOut({ ...rowFor('other', 'msg-p4'), content: JSON.stringify({ text: '别的消息的回复' }) });

    expect(getChatOutboundForInboundIds(['in-a', 'in-b'])).toEqual([{ id: 'msg-p1', text: '已发出的一半' }]);
    expect(getChatOutboundForInboundIds([])).toEqual([]);
  });

  function rowFor(inReplyTo: string, id: string) {
    return {
      id,
      kind: 'chat',
      in_reply_to: inReplyTo,
      deliver_after: null,
      recurrence: null,
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: null,
      content: '{}',
    };
  }
});

describe('writeMessageOut inbound-read degradation', () => {
  let pendingDir: string;

  beforeEach(() => {
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-outdegrade-events-'));
    _setRuntimeEventsDirResolverForTests(() => pendingDir);
  });

  afterEach(() => {
    _setRuntimeEventsDirResolverForTests(null);
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  function pendingEvents(): Array<Record<string, unknown>> {
    return fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>);
  }

  it('still writes the outbound row when the inbound snapshot read throws', () => {
    const { inbound } = initTestSessionDb();
    inbound.exec('DROP TABLE messages_in');

    const seq = writeMessageOut({
      id: 'msg-degraded',
      kind: 'system',
      content: JSON.stringify({ action: 'write_feed_score', item_id: 42 }),
    });

    expect(seq % 2).toBe(1);
    const row = getOutboundDb().prepare('SELECT id, seq FROM messages_out WHERE id = ?').get('msg-degraded') as
      { id: string; seq: number } | undefined;
    expect(row).toEqual({ id: 'msg-degraded', seq });

    const events = pendingEvents();
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('agent.outbound-write-degraded');
    expect(events[0].severity).toBe('error');
    const detail = JSON.parse(events[0].detail_json as string) as Record<string, unknown>;
    expect(detail.stage).toBe('inbound-seq-read');
    expect(detail.recovered).toBe(true);
    expect(detail.seq).toBe(seq);
    expect(detail.messageKind).toBe('system');
    expect(typeof detail.rawError).toBe('string');
    expect((detail.rawError as string).length).toBeGreaterThan(0);
  });

  it('emits no degradation event on the healthy path', () => {
    initTestSessionDb();
    writeMessageOut({ id: 'msg-healthy', kind: 'chat', content: JSON.stringify({ text: 'hi' }) });
    writeMessageOut({ id: 'msg-healthy-2', kind: 'chat', content: '{}' });
    expect(pendingEvents().filter((event) => event.kind === 'agent.outbound-write-degraded')).toHaveLength(0);
    expect(pendingEvents().filter((event) => event.kind === 'agent.inbound-read-verified')).toHaveLength(1);
  });

  it('records a real recovery after a failed read, without repeating healthy signals', () => {
    const { inbound } = initTestSessionDb();
    inbound.exec('DROP TABLE messages_in');
    writeMessageOut({ id: 'unreadable', kind: 'system', content: '{}' });
    inbound.exec('CREATE TABLE messages_in (seq INTEGER)');
    writeMessageOut({ id: 'readable', kind: 'system', content: '{}' });
    writeMessageOut({ id: 'still-readable', kind: 'system', content: '{}' });
    expect(pendingEvents().filter((event) => event.kind === 'agent.inbound-read-verified')).toHaveLength(1);
  });

  it('does not publish readability when the outbound transaction fails to commit', () => {
    const outbound = getOutboundDb();
    const original = outbound.exec.bind(outbound);
    const exec = spyOn(outbound, 'exec').mockImplementation((sql) => {
      if (sql === 'COMMIT') throw new Error('commit failed');
      return original(sql);
    });
    try {
      expect(() => writeMessageOut({ id: 'failed-commit', kind: 'chat', content: '{}' })).toThrow('commit failed');
      expect(pendingEvents()).toHaveLength(0);
      expect(outbound.prepare("SELECT value FROM session_state WHERE key='inbound-seq-read-health'").get()).toBeNull();
    } finally {
      exec.mockRestore();
    }
  });

  it('waits for the Host journal before acquiring the outbound writer lock', () => {
    const { inbound } = initTestSessionDb();
    const prepare = spyOn(inbound, 'prepare').mockImplementationOnce(() => {
      expect(getOutboundDb().inTransaction).toBe(false);
      throw Object.assign(new Error('journal active'), { code: 'SQLITE_READONLY_ROLLBACK' });
    });
    try {
      const seq = writeMessageOut({ id: 'after-journal', kind: 'chat', content: '{}' });
      expect(seq % 2).toBe(1);
      const verified = pendingEvents().find((event) => event.kind === 'agent.inbound-read-verified')!;
      expect(JSON.parse(verified.detail_json as string).retries).toBe(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it('bounds persistent journal waits without retrying unrelated read errors', () => {
    const { inbound } = initTestSessionDb();
    let clock = 0;
    const now = spyOn(performance, 'now').mockImplementation(() => clock);
    const wait = spyOn(Atomics, 'wait').mockImplementation(() => {
      clock += 25;
      return 'timed-out';
    });
    const prepare = spyOn(inbound, 'prepare').mockImplementation(() => {
      throw Object.assign(new Error('journal remains'), { code: 'SQLITE_READONLY_ROLLBACK' });
    });
    try {
      expect(readInboundSeqHint()).toMatchObject({
        maxSeq: 0,
        elapsedMs: 5000,
        error: { code: 'SQLITE_READONLY_ROLLBACK' },
      });
      prepare.mockImplementation(() => {
        throw Object.assign(new Error('corrupt'), { code: 'SQLITE_CORRUPT' });
      });
      wait.mockClear();
      expect(readInboundSeqHint().error).toMatchObject({ code: 'SQLITE_CORRUPT' });
      expect(wait).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      wait.mockRestore();
      now.mockRestore();
    }
  });

  it('keeps assigning odd seqs above outbound max while inbound is unreadable', () => {
    const { inbound } = initTestSessionDb();
    inbound.exec('DROP TABLE messages_in');
    const a = writeMessageOut({ id: 'msg-d1', kind: 'chat', content: '{}' });
    const b = writeMessageOut({ id: 'msg-d2', kind: 'chat', content: '{}' });
    expect(a % 2).toBe(1);
    expect(b % 2).toBe(1);
    expect(b).toBeGreaterThan(a);
  });
});

describe('writeMessageOut stale outbound handle recovery', () => {
  let dir: string;
  let pendingDir: string;
  const savedInbound = process.env.NANOCLAW_INBOUND_DB;
  const savedOutbound = process.env.NANOCLAW_OUTBOUND_DB;

  function createOutboundFile(p: string): void {
    const db = new Database(p);
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages_out (
        id TEXT PRIMARY KEY, seq INTEGER UNIQUE, in_reply_to TEXT, timestamp TEXT NOT NULL,
        deliver_after TEXT, recurrence TEXT, kind TEXT NOT NULL,
        platform_id TEXT, channel_type TEXT, thread_id TEXT, content TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS processing_ack (
        message_id TEXT PRIMARY KEY, status TEXT NOT NULL, status_changed TEXT NOT NULL, incarnation_id TEXT
      );
    `);
    db.close();
  }

  beforeEach(() => {
    closeSessionDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-stalehandle-'));
    pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-stalehandle-events-'));
    _setRuntimeEventsDirResolverForTests(() => pendingDir);

    const inboundPath = path.join(dir, 'inbound.db');
    const inboundDb = new Database(inboundPath);
    inboundDb.exec('PRAGMA journal_mode = DELETE');
    inboundDb.exec(`
      CREATE TABLE messages_in (
        id TEXT PRIMARY KEY, seq INTEGER UNIQUE, kind TEXT NOT NULL, timestamp TEXT NOT NULL,
        status TEXT DEFAULT 'pending', process_after TEXT, recurrence TEXT, series_id TEXT,
        tries INTEGER DEFAULT 0, trigger INTEGER NOT NULL DEFAULT 1,
        platform_id TEXT, channel_type TEXT, thread_id TEXT, content TEXT NOT NULL
      );
    `);
    inboundDb.close();
    createOutboundFile(path.join(dir, 'outbound.db'));

    process.env.NANOCLAW_INBOUND_DB = inboundPath;
    process.env.NANOCLAW_OUTBOUND_DB = path.join(dir, 'outbound.db');
  });

  afterEach(() => {
    closeSessionDb();
    if (savedInbound === undefined) delete process.env.NANOCLAW_INBOUND_DB;
    else process.env.NANOCLAW_INBOUND_DB = savedInbound;
    if (savedOutbound === undefined) delete process.env.NANOCLAW_OUTBOUND_DB;
    else process.env.NANOCLAW_OUTBOUND_DB = savedOutbound;
    _setRuntimeEventsDirResolverForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(pendingDir, { recursive: true, force: true });
  });

  function pendingEvents(): Array<Record<string, unknown>> {
    return fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>);
  }

  it('reopens the handle and retries once after the file is replaced', () => {
    const outboundPath = process.env.NANOCLAW_OUTBOUND_DB!;
    const first = writeMessageOut({ id: 'msg-before', kind: 'chat', content: '{}' });
    expect(first % 2).toBe(1);

    fs.renameSync(outboundPath, `${outboundPath}.quarantined`);
    createOutboundFile(outboundPath);

    const second = writeMessageOut({ id: 'msg-after-replace', kind: 'system', content: '{}' });
    expect(second % 2).toBe(1);

    const current = new Database(outboundPath, { readonly: true });
    const row = current.prepare('SELECT id FROM messages_out WHERE id = ?').get('msg-after-replace') as
      { id: string } | undefined;
    current.close();
    expect(row).toEqual({ id: 'msg-after-replace' });

    const reopenEvents = pendingEvents().filter((e) => {
      const detail = JSON.parse(e.detail_json as string) as Record<string, unknown>;
      return e.kind === 'agent.outbound-write-degraded' && detail.stage === 'outbound-reopen';
    });
    expect(reopenEvents).toHaveLength(1);
    const detail = JSON.parse(reopenEvents[0].detail_json as string) as Record<string, unknown>;
    expect(detail.recovered).toBe(true);
    expect(detail.seq).toBe(second);
    expect(typeof detail.errorCode).toBe('string');
  });

  it('propagates a non-stale-handle error without a reopen retry', () => {
    const first = writeMessageOut({ id: 'msg-dup-stale', kind: 'chat', content: '{}' });
    expect(first % 2).toBe(1);
    expect(() => writeMessageOut({ id: 'msg-dup-stale', kind: 'chat', content: '{}' })).toThrow();
    expect(pendingEvents().filter((event) => event.kind === 'agent.outbound-write-degraded')).toHaveLength(0);
    expect(pendingEvents().filter((event) => event.kind === 'agent.inbound-read-verified')).toHaveLength(1);
  });
});

describe('hasVisibleOutboundSince', () => {
  function write(id: string, kind: string, content = JSON.stringify({ text: 'x' })): number {
    return writeMessageOut({
      id,
      kind,
      content,
      in_reply_to: null,
      deliver_after: null,
      recurrence: null,
      platform_id: 'telegram:-100',
      channel_type: 'telegram',
      thread_id: 'telegram:-100:9',
    });
  }

  it('sees user-visible kinds', () => {
    for (const kind of ['chat', 'chat-sdk', 'widget_attachment']) {
      const since = getMaxOutboundSeq();
      write(`msg-${kind}`, kind);
      expect(hasVisibleOutboundSince(since)).toBe(true);
    }
  });

  it('ignores internal kinds — a mid-turn chronicle write is not a reply', () => {
    for (const kind of ['chronicle_command', 'system', 'review-report']) {
      const since = getMaxOutboundSeq();
      write(`msg-internal-${kind}`, kind);
      expect(hasVisibleOutboundSince(since)).toBe(false);
    }
  });

  it('still ignores the poll loop’s own agent_error notice', () => {
    const since = getMaxOutboundSeq();
    write('msg-notice', 'chat', JSON.stringify({ text: 'failed', agent_error: true }));
    expect(hasVisibleOutboundSince(since)).toBe(false);
  });

  it('a chronicle write followed by a real reply still counts as a reply', () => {
    const since = getMaxOutboundSeq();
    write('msg-q', 'chronicle_command');
    write('msg-reply', 'chat');
    expect(hasVisibleOutboundSince(since)).toBe(true);
  });

  it('excludes rows at or before sinceSeq', () => {
    write('msg-old', 'chat');
    const since = getMaxOutboundSeq();
    expect(hasVisibleOutboundSince(since)).toBe(false);
  });
});
