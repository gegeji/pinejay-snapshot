import Database from 'better-sqlite3';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureSchema } from '../../shared/db/session-db.js';

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../core/session/session-manager.js', async () => {
  const nodePath = await import('node:path');
  return { sessionDir: (group: string, session: string) => nodePath.join(fixture.root, 'sessions', group, session) };
});
vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: (id: string) => ({ id, name: id }) }));
vi.mock('../../shared/db/sessions.js', () => {
  const sessions = [
    { id: 'sess-read', agent_group_id: 'qa_reading', messaging_group_id: 'mg-2', created_at: '2026-01-01' },
  ];
  return {
    getSession: (id: string) => sessions.find((session) => session.id === id),
    getAllSessions: () => sessions,
  };
});

import type { InboundTextCopy } from '../../shared/db/inbound-text-copies.js';
import { createBackfill, type Backfill } from './backfill.js';
import type { HandoffMode } from './chronicle-handoffs.js';
import { createChronicleReplay, type ChronicleReplay } from './chronicle-replay.js';
import { LIFE_TURN_EXAMPLES, LIFE_TURN_NOTE_RULE, LIFE_TURN_PICK_RULE, WIKI_INSTRUCTIONS } from './instructions.js';
import { createWikiServiceHandler } from './container-service.js';
import { openWikiDb } from './db.js';
import { createExternal, issueToken, recordIngest, revertIngest, type External } from './external.js';
import { Library } from './library.js';

const NOW = new Date('2026-11-22T12:00:00.000Z');
const OWNER = 'telegram:owner';

let db: Database.Database;
let mode: HandoffMode;
let replay: ChronicleReplay;
let external: External;
let backfill: Backfill;
let started: { id: string; prompt: string }[];
let taskStatus: Map<string, string>;
const stopTask = vi.fn<(group: string, session: string, task: string) => void>();
let copies: Map<string, InboundTextCopy>;
let server: http.Server;
let base: string;

function folder(group: string, session: string) {
  return path.join(fixture.root, 'sessions', group, session);
}

function inbound(seq: number, text: string, at: string) {
  const store = new Database(path.join(folder('qa_reading', 'sess-read'), 'inbound.db'));
  store
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'chat', ?, 'completed', ?)`,
    )
    .run(`in-${seq}`, seq, at, JSON.stringify({ sender: { user_id: OWNER }, text }));
  store.close();
  copies.set(`sess-read/in-${seq}`, {
    idemKey: `k-${seq}`,
    channelType: 'telegram',
    platformId: 'chat',
    threadId: null,
    platformMessageId: `in-${seq}`,
    senderUserId: OWNER,
    text,
    attachments: [],
    receivedAt: at,
  });
}

function outbound(seq: number, content: Record<string, unknown>, at: string) {
  const store = new Database(path.join(folder('qa_reading', 'sess-read'), 'outbound.db'));
  store
    .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', ?)`)
    .run(`out-${seq}`, seq, at, JSON.stringify(content));
  store.close();
}

function doneSegment(key: string, epoch: number, discussedAt: string, group = 'qa_reading') {
  db.prepare(
    `INSERT INTO backfill_segments (segment_key, agent_group_id, session_id, epoch, turn_from, turn_to, first_message_id,
       discussed_at, status, trigger, attempts, queued_at, finished_at)
     VALUES (?, ?, 'sess-read', ?, 0, 4, 'in-1', ?, 'done', 'manual', 1, ?, ?)`,
  ).run(key, group, epoch, discussedAt, NOW.toISOString(), NOW.toISOString());
}

function finishedIngest(requestId: string): string {
  const token = issueToken(db, { label: 'Lody', actor: 'operator' }, NOW).token;
  const { ingest } = recordIngest(
    db,
    token,
    {
      requestId,
      source: 'lody',
      sessionId: 'invented-session-1',
      sessionTitle: 'Invented paper reading',
      topic: 'Sparse retrieval',
      request: { turnId: 't-req' },
      turns: [
        {
          id: 't-1',
          index: 1,
          role: 'user',
          author: 'You',
          text: '示例师傅让我改做示例矮凳',
          at: '2026-11-20T08:00:00Z',
        },
        {
          id: 't-2',
          index: 2,
          role: 'assistant',
          author: 'Claude',
          text: '可以先画图纸。',
          at: '2026-11-20T08:01:00Z',
        },
        { id: 't-req', index: 3, role: 'user', author: 'You', text: 'Record this.', at: '2026-11-20T08:40:00Z' },
        { id: 't-4', index: 4, role: 'user', author: 'You', text: '示例丙的板凳也没选上', at: '2026-11-20T08:50:00Z' },
      ],
    },
    NOW,
  );
  db.prepare(`UPDATE external_ingests SET status = 'done', task_id = ? WHERE id = ?`).run(
    `own-${requestId}`,
    ingest.ingestId,
  );
  return ingest.ingestId;
}

function ledger(table: 'external_ingests' | 'backfill_segments', key: string) {
  const column = table === 'external_ingests' ? 'id' : 'segment_key';
  return db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).get(key) as Record<string, any>;
}

async function call(op: string, body: Record<string, unknown>, bearer = 'token-run') {
  const response = await fetch(`${base}/wiki/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

function runningTask(): { taskId: string; sessionId: string } {
  const last = started[started.length - 1]!;
  return { taskId: last.id, sessionId: `run-${last.id}` };
}

beforeEach(async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-replay-'));
  db = openWikiDb(':memory:');
  mode = 'review';
  started = [];
  taskStatus = new Map();
  stopTask.mockReset();
  copies = new Map();
  fs.mkdirSync(folder('qa_reading', 'sess-read'), { recursive: true });
  ensureSchema(path.join(folder('qa_reading', 'sess-read'), 'inbound.db'), 'inbound');
  ensureSchema(path.join(folder('qa_reading', 'sess-read'), 'outbound.db'), 'outbound');
  inbound(1, '示例甲说下周木工课改到下午', '2026-11-01T09:00:00.000Z');
  outbound(1, { text: '好的。' }, '2026-11-01T09:01:00.000Z');
  outbound(2, { sessionReset: true }, '2026-11-02T09:00:00.000Z');
  inbound(2, '示例乙的花架被市集选中了', '2026-11-03T09:00:00.000Z');
  outbound(3, { text: '恭喜。' }, '2026-11-03T09:01:00.000Z');
  const agent = {
    runTask: (_group: string, request: { id: string; prompt: string }) => {
      started.push({ id: request.id, prompt: request.prompt });
      return { sessionId: `run-${request.id}`, taskId: request.id, created: true };
    },
    stopTask,
  };
  const query = {
    listTasks: (_g: string, _s: string, filter?: { seriesOrId?: string }) => [
      {
        id: String(filter?.seriesOrId),
        seriesId: null,
        status: taskStatus.get(String(filter?.seriesOrId)) ?? 'processing',
        recurrence: null,
        content: '{}',
      },
    ],
  };
  replay = createChronicleReplay({
    db: () => db,
    handoffMode: () => mode,
    isWikiGroup: (group) => group === 'soul_agent',
    agent: agent as never,
    query: query as never,
  });
  external = createExternal({ db: () => db, isWikiGroup: () => true, agent: agent as never, query: query as never });
  backfill = createBackfill({
    db: () => db,
    settings: () => ({ on: true, inScope: () => true, nightly: 0, agentGroupId: 'soul_agent' }),
    isWikiGroup: () => true,
    timezone: () => 'UTC',
    agent: agent as never,
    query: query as never,
    segments: () => [],
  });
  const library = new Library(db, () => path.join(fixture.root, 'kb'));
  const handler = createWikiServiceHandler({
    resolveBearerIdentity: (bearer) => {
      if (bearer === 'token-run') return { agentGroupId: 'soul_agent', sessionId: runningTask().sessionId };
      if (bearer === 'token-soul') return { agentGroupId: 'soul_agent', sessionId: 'sess-soul' };
      return null;
    },
    db: () => db,
    library: () => library,
    isWikiGroup: (group) => group === 'soul_agent',
    isOwner: (userId) => userId === OWNER,
    now: () => NOW,
    hostTextCopy: (location, id) => copies.get(`${location.sessionId}/${id}`) ?? null,
    models: { structuredTurn: async () => ({}) },
    backfill,
    external,
    chronicle: replay,
    handoffMode: () => mode,
  });
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('queueing chronicle runs', () => {
  it('queues finished ingests and done segments once, and refuses while the hand-off is off', () => {
    const ingestId = finishedIngest('lody-req-0001');
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    doneSegment('sess-read:0', 0, '2026-11-01T09:00:00.000Z', 'qa_other');
    expect(replay.queueIngests({ limit: 5 }, NOW).map((run) => run.id)).toEqual([ingestId]);
    expect(replay.queueSegments({ limit: 5, agentGroupId: 'qa_reading' }, NOW).map((run) => run.id)).toEqual([
      'sess-read:1',
    ]);
    expect(replay.queueIngests({ limit: 5 }, NOW)).toEqual([]);
    expect(() => replay.queueSegments({ limit: 5, segmentKey: 'sess-read:1' }, NOW)).toThrow(/already had/);
    mode = 'off';
    expect(() => replay.queueSegments({ limit: 5 }, NOW)).toThrow(/off/);
  });

  it('only takes a finished ingest and a done segment', () => {
    const ingestId = finishedIngest('lody-req-0001');
    db.prepare(`UPDATE external_ingests SET status = 'reverted' WHERE id = ?`).run(ingestId);
    expect(() => replay.queueIngests({ limit: 5, ingestId }, NOW)).toThrow(/reverted/);
    expect(replay.queueIngests({ limit: 5 }, NOW)).toEqual([]);
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    db.prepare(`UPDATE backfill_segments SET status = 'queued' WHERE segment_key = 'sess-read:1'`).run();
    expect(() => replay.queueSegments({ limit: 5, segmentKey: 'sess-read:1' }, NOW)).toThrow(/queued/);
  });
});

describe('running them', () => {
  it('keeps a queued replay pending until its citation supplement finishes', () => {
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    replay.queueSegments({ limit: 1 }, NOW);
    const status = db.prepare("UPDATE backfill_segments SET status = ?, run_kind = 'supplement' WHERE segment_key = ?");
    status.run('queued', 'sess-read:1');
    replay.tick(NOW);
    expect(started).toHaveLength(0);
    expect(ledger('backfill_segments', 'sess-read:1')).toMatchObject({
      chronicle_status: 'queued',
      chronicle_attempts: 0,
    });
    status.run('done', 'sess-read:1');
    replay.tick(NOW);
    expect(started).toHaveLength(1);
    expect(ledger('backfill_segments', 'sess-read:1')).toMatchObject({
      chronicle_status: 'running',
      chronicle_attempts: 1,
    });
  });

  it('runs one at a time, waits for a page-writing task, and does not run a done one again', () => {
    const ingestId = finishedIngest('lody-req-0001');
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    replay.queueIngests({ limit: 5 }, NOW);
    replay.queueSegments({ limit: 5 }, NOW);
    db.prepare(`UPDATE backfill_segments SET status = 'running' WHERE segment_key = 'sess-read:1'`).run();
    replay.tick(NOW);
    expect(started).toEqual([]);
    db.prepare(`UPDATE backfill_segments SET status = 'done' WHERE segment_key = 'sess-read:1'`).run();
    replay.tick(NOW);
    replay.tick(NOW);
    expect(started).toHaveLength(1);
    expect(started[0]!.prompt).toContain('writes no page');
    expect(ledger('external_ingests', ingestId)).toMatchObject({ chronicle_status: 'running', chronicle_attempts: 1 });
    db.prepare(`UPDATE backfill_segments SET status = 'queued' WHERE segment_key = 'sess-read:1'`).run();
    backfill.tick(NOW);
    expect(started).toHaveLength(1);
    db.prepare(`UPDATE backfill_segments SET status = 'done' WHERE segment_key = 'sess-read:1'`).run();
    taskStatus.set(started[0]!.id, 'completed');
    replay.tick(NOW);
    expect(ledger('external_ingests', ingestId)).toMatchObject({ chronicle_status: 'done', status: 'done' });
    expect(started).toHaveLength(2);
    expect(started[1]!.prompt).toContain('"epoch": 1');
    expect(replay.queueIngests({ limit: 5 }, NOW)).toEqual([]);
    expect(() => replay.queueIngests({ limit: 5, ingestId }, NOW)).toThrow(/already had/);
  });

  it('lets a failed run be queued once more, never a third time', () => {
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    for (const attempt of [1, 2]) {
      expect(replay.queueSegments({ limit: 5 }, NOW).map((run) => run.attempt)).toEqual([attempt]);
      replay.tick(NOW);
      taskStatus.set(runningTask().taskId, 'failed');
      replay.tick(NOW);
      expect(ledger('backfill_segments', 'sess-read:1')).toMatchObject({
        chronicle_status: 'failed',
        chronicle_error: 'task-failed',
        chronicle_attempts: attempt,
        status: 'done',
      });
    }
    expect(replay.queueSegments({ limit: 5 }, NOW)).toEqual([]);
  });
});

describe('undoing an ingest', () => {
  it('releases the writer after undo when a replay has no recorded session', () => {
    const ingest = finishedIngest('lody-req-0001');
    replay.queueIngests({ limit: 1 }, NOW);
    replay.tick(NOW);
    db.prepare('UPDATE external_ingests SET chronicle_run_session_id = NULL WHERE id = ?').run(ingest);
    revertIngest(db, ingest, 'operator', NOW);
    const next = finishedIngest('lody-req-0002');
    db.prepare("UPDATE external_ingests SET status = 'queued' WHERE id = ?").run(next);
    replay.tick(NOW);
    expect(stopTask).not.toHaveBeenCalled();
    expect(ledger('external_ingests', ingest)).toMatchObject({
      chronicle_status: 'stopped',
      chronicle_error: 'ingest-reverted',
    });
    external.tick(NOW);
    expect(started).toHaveLength(2);
  });

  it('ends its queued chronicle run, and refuses the running one any further turn', async () => {
    const queued = finishedIngest('lody-req-0001');
    replay.queueIngests({ limit: 1 }, NOW);
    revertIngest(db, queued, 'operator', NOW);
    expect(ledger('external_ingests', queued)).toMatchObject({
      chronicle_status: 'stopped',
      chronicle_error: 'ingest-reverted',
    });
    replay.tick(NOW);
    expect(started).toEqual([]);

    const running = finishedIngest('lody-req-0002');
    replay.queueIngests({ limit: 1 }, NOW);
    replay.tick(NOW);
    const basis = { kind: 'chronicle', taskId: runningTask().taskId };
    revertIngest(db, running, 'operator', NOW);
    expect((await call('note_life_turns', { positions: [0], note: '讲到师傅', basis })).status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chronicle_handoffs').get()).toEqual({ n: 0 });
    expect(() => replay.queueIngests({ limit: 1, ingestId: running }, NOW)).toThrow(/reverted/);
    const next = finishedIngest('lody-req-0003');
    db.prepare("UPDATE external_ingests SET status = 'queued' WHERE id = ?").run(next);
    stopTask.mockImplementationOnce(() => {
      throw new Error('stop unavailable');
    });
    external.tick(NOW);
    replay.tick(NOW);
    external.tick(NOW);
    expect(started).toHaveLength(1);
    expect(stopTask).toHaveBeenCalledWith('soul_agent', `run-${basis.taskId}`, basis.taskId);
    replay.tick(NOW);
    expect(stopTask).toHaveBeenCalledTimes(2);
    expect(ledger('external_ingests', running)).toMatchObject({
      chronicle_status: 'stopped',
      chronicle_error: 'ingest-reverted',
    });
    external.tick(NOW);
    expect(started).toHaveLength(2);
  });
});

describe('the chronicle basis', () => {
  it('hands in user turns of its own snapshot, recorded under the ingest so its undo revokes them', async () => {
    const ingestId = finishedIngest('lody-req-0001');
    replay.queueIngests({ limit: 1 }, NOW);
    replay.tick(NOW);
    const basis = { kind: 'chronicle', taskId: runningTask().taskId };
    expect((await call('note_life_turns', { positions: [1], note: 'x', basis })).status).toBe(400);
    expect((await call('note_life_turns', { positions: [0], note: '讲到师傅', basis })).status).toBe(200);
    const rows = db.prepare('SELECT origin, origin_ref, text, status FROM chronicle_handoffs').all();
    expect(rows).toEqual([
      { origin: 'external', origin_ref: ingestId, text: '示例师傅让我改做示例矮凳', status: 'held' },
    ]);
  });

  it('hands in only turns of its own segment', async () => {
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    replay.queueSegments({ limit: 1 }, NOW);
    replay.tick(NOW);
    const basis = { kind: 'chronicle', taskId: runningTask().taskId };
    const other = await call('note_life_turns', {
      turns: [{ sessionId: 'sess-read', epoch: 0, seq: 1 }],
      note: 'x',
      basis,
    });
    expect(other.status).toBe(403);
    const own = await call('note_life_turns', {
      turns: [{ sessionId: 'sess-read', epoch: 1, seq: 2 }],
      note: '讲到示例乙',
      basis,
    });
    expect(own.status).toBe(200);
    expect(db.prepare('SELECT source_key, origin, origin_ref FROM chronicle_handoffs').all()).toEqual([
      { source_key: 'wiki:sess-read:1:2', origin: 'backfill', origin_ref: 'sess-read:1' },
    ]);
  });

  it('refuses every page write and citation, outside its own run and once the run has ended', async () => {
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    replay.queueSegments({ limit: 1 }, NOW);
    replay.tick(NOW);
    const basis = { kind: 'chronicle', taskId: runningTask().taskId };
    for (const [op, body] of [
      ['create_page', { title: '木工入门' }],
      ['write_section', { pageId: 'pg_x', baseVersion: 1, heading: null, paragraphs: [], summary: 'x' }],
      ['add_question', { pageId: 'pg_x', askedOn: '2026-11-03', question: 'q', answered: false }],
      ['set_related', { pageId: 'pg_x', related: [] }],
      ['cite', { pageId: 'pg_x', kind: 'unsourced', note: 'x' }],
      ['cite_question', { questionId: 'q_x', citations: [] }],
    ] as const) {
      expect((await call(op, { ...body, basis })).status).toBe(403);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM pages').get()).toEqual({ n: 0 });
    const turns = [{ sessionId: 'sess-read', epoch: 1, seq: 2 }];
    expect((await call('note_life_turns', { turns, note: 'x', basis }, 'token-soul')).status).toBe(403);
    taskStatus.set(basis.taskId, 'completed');
    replay.tick(NOW);
    expect((await call('note_life_turns', { turns, note: 'x', basis })).status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM chronicle_handoffs').get()).toEqual({ n: 0 });
  });
});

describe('the picking rule', () => {
  it('is the same rule, note rule and invented examples in the page rules and in both run prompts', () => {
    const ingestId = finishedIngest('lody-req-0001');
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    replay.queueIngests({ limit: 1 }, NOW);
    replay.tick(NOW);
    taskStatus.set(runningTask().taskId, 'completed');
    replay.queueSegments({ limit: 1 }, NOW);
    replay.tick(NOW);
    expect(started).toHaveLength(2);
    expect(ledger('external_ingests', ingestId).chronicle_status).toBe('done');
    for (const text of [WIKI_INSTRUCTIONS, started[0]!.prompt, started[1]!.prompt]) {
      expect(text).toContain(LIFE_TURN_PICK_RULE);
      expect(text).toContain(LIFE_TURN_NOTE_RULE);
      for (const example of LIFE_TURN_EXAMPLES) expect(text).toContain(example);
    }
    expect(LIFE_TURN_EXAMPLES.length).toBeGreaterThanOrEqual(2);
  });
});

describe('running a done chronicle run again', () => {
  async function doneIngestRun(requestId: string) {
    const ingestId = finishedIngest(requestId);
    replay.queueIngests({ limit: 1, ingestId }, NOW);
    replay.tick(NOW);
    return ingestId;
  }

  it('takes only done runs, counts the attempt, and keeps turns already handed in to one record', async () => {
    mode = 'on';
    const ingestId = await doneIngestRun('lody-req-0001');
    const basis = { kind: 'chronicle', taskId: runningTask().taskId };
    expect((await call('note_life_turns', { positions: [0], note: '讲到师傅', basis })).status).toBe(200);
    db.prepare(`UPDATE chronicle_handoffs SET status = 'written', fragment_id = 7`).run();
    expect(() => replay.rerun({ source: 'ingest', ids: [ingestId] }, NOW)).toThrow(/only a done run/);
    taskStatus.set(basis.taskId, 'completed');
    replay.tick(NOW);
    expect(replay.rerun({ source: 'ingest', ids: [ingestId] }, NOW)).toEqual([
      { source: 'ingest', id: ingestId, topic: 'Sparse retrieval', attempt: 2 },
    ]);
    replay.tick(NOW);
    expect(ledger('external_ingests', ingestId)).toMatchObject({ chronicle_status: 'running', chronicle_attempts: 2 });
    const again = { kind: 'chronicle', taskId: runningTask().taskId };
    expect(again.taskId).not.toBe(basis.taskId);
    expect((await call('note_life_turns', { positions: [0], note: '再交一次', basis: again })).status).toBe(200);
    expect((await call('note_life_turns', { positions: [3], note: '讲到示例丙', basis: again })).status).toBe(200);
    expect(
      db.prepare('SELECT source_key, status, fragment_id, note FROM chronicle_handoffs ORDER BY source_key').all(),
    ).toEqual([
      { source_key: expect.stringMatching(/^lody:xs_\w+:0$/), status: 'written', fragment_id: 7, note: '讲到师傅' },
      {
        source_key: expect.stringMatching(/^lody:xs_\w+:3$/),
        status: 'released',
        fragment_id: null,
        note: '讲到示例丙',
      },
    ]);
  });

  it('refuses a run that never ran, failed or is queued, a segment the same way, and a switched-off hand-off', () => {
    const neverRun = finishedIngest('lody-req-0001');
    expect(() => replay.rerun({ source: 'ingest', ids: [neverRun] }, NOW)).toThrow(/not run/);
    replay.queueIngests({ limit: 1 }, NOW);
    expect(() => replay.rerun({ source: 'ingest', ids: [neverRun] }, NOW)).toThrow(/queued/);
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    db.prepare(`UPDATE backfill_segments SET chronicle_status = 'failed' WHERE segment_key = 'sess-read:1'`).run();
    expect(() => replay.rerun({ source: 'segment', ids: ['sess-read:1'] }, NOW)).toThrow(/failed/);
    db.prepare(`UPDATE backfill_segments SET chronicle_status = 'done' WHERE segment_key = 'sess-read:1'`).run();
    expect(replay.rerun({ source: 'segment', ids: ['sess-read:1'] }, NOW).map((run) => run.id)).toEqual([
      'sess-read:1',
    ]);
    expect(() => replay.rerun({ source: 'segment', ids: [] }, NOW)).toThrow(/--segment/);
    mode = 'off';
    expect(() => replay.rerun({ source: 'segment', ids: ['sess-read:1'] }, NOW)).toThrow(/off/);
  });
});

describe('the request turn in a chronicle run', () => {
  it('is marked in the prompt and refused, while a Pinejay turn with the same words is taken', async () => {
    finishedIngest('lody-req-0001');
    replay.queueIngests({ limit: 1 }, NOW);
    replay.tick(NOW);
    expect(started[0]!.prompt).toMatch(/<turn position="2"[^>]* request="true">/);
    expect(started[0]!.prompt).not.toMatch(/<turn position="0"[^>]* request="true">/);
    const basis = { kind: 'chronicle', taskId: runningTask().taskId };
    const refused = await call('note_life_turns', { positions: [2], note: 'x', basis });
    expect(refused).toMatchObject({ status: 400, body: { code: 'request-turn' } });
    expect((await call('note_life_turns', { positions: [3], note: '讲到示例丙', basis })).status).toBe(200);
    taskStatus.set(basis.taskId, 'completed');
    replay.tick(NOW);
    inbound(3, 'Record this.', '2026-11-03T09:05:00.000Z');
    doneSegment('sess-read:1', 1, '2026-11-03T09:00:00.000Z');
    replay.queueSegments({ limit: 1 }, NOW);
    replay.tick(NOW);
    const segment = { kind: 'chronicle', taskId: runningTask().taskId };
    const pinejay = await call('note_life_turns', {
      turns: [{ sessionId: 'sess-read', epoch: 1, seq: 3 }],
      note: '讲到要记下',
      basis: segment,
    });
    expect(pinejay.status).toBe(200);
    expect(db.prepare('SELECT text FROM chronicle_handoffs ORDER BY source_key').all()).toEqual([
      { text: '示例丙的板凳也没选上' },
      { text: 'Record this.' },
    ]);
  });
});
