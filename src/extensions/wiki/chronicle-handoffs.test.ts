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
    { id: 'sess-soul', agent_group_id: 'soul_agent', messaging_group_id: 'mg-1', created_at: '2026-01-01' },
    { id: 'sess-read', agent_group_id: 'qa_reading', messaging_group_id: 'mg-2', created_at: '2026-01-01' },
    { id: 'sess-other', agent_group_id: 'qa_other', messaging_group_id: 'mg-3', created_at: '2026-01-01' },
  ];
  return {
    getSession: (id: string) => sessions.find((session) => session.id === id),
    getAllSessions: () => sessions,
  };
});

import { CHRONICLE_AGENT_GROUP_ID, CHRONICLE_WEB_AGENT_GROUP_ID } from '../chronicle/db/access-policy.js';
import {
  dropHandoffs,
  listHandoffs,
  releaseHandoffs,
  wikiChronicleHandoffs,
  type HandoffMode,
} from './chronicle-handoffs.js';
import { createBackfill } from './backfill.js';
import { createWikiServiceHandler, WIKI_PAGES_PATH_PREFIX } from './container-service.js';
import { openWikiDb } from './db.js';
import { createExternal, issueToken, recordIngest, revertIngest, type External } from './external.js';
import type { InboundTextCopy } from '../../shared/db/inbound-text-copies.js';
import { Library } from './library.js';
import { WIKI_PAGE_READER_GROUP_IDS } from './wiki-groups.js';

const NOW = new Date('2026-11-20T12:00:00.000Z');
const OWNER = 'telegram:owner';

let db: Database.Database;
let mode: HandoffMode;
let external: External;
let journal: Map<string, { senderUserId: string; senderIsBot: boolean; receivedAt: string; text: string }>;
let copies: Map<string, InboundTextCopy>;
let servers: http.Server[];
let base: string;
let pagesBase: string;

function folder(group: string, session: string) {
  return path.join(fixture.root, 'sessions', group, session);
}

function addSession(group: string, session: string) {
  fs.mkdirSync(folder(group, session), { recursive: true });
  ensureSchema(path.join(folder(group, session), 'inbound.db'), 'inbound');
  ensureSchema(path.join(folder(group, session), 'outbound.db'), 'outbound');
}

function inbound(
  group: string,
  session: string,
  seq: number,
  text: string,
  at: string,
  sender = OWNER,
  options: { copied?: boolean; hostText?: string } = {},
) {
  const store = new Database(path.join(folder(group, session), 'inbound.db'));
  store
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'chat', ?, 'completed', ?)`,
    )
    .run(`in-${session}-${seq}`, seq, at, JSON.stringify({ sender: { user_id: sender }, text }));
  store.close();
  if (options.copied === false) return;
  copies.set(`${session}/in-${session}-${seq}`, {
    idemKey: `telegram:chat:${session}:in-${session}-${seq}`,
    channelType: 'telegram',
    platformId: `chat-${session}`,
    threadId: null,
    platformMessageId: `in-${session}-${seq}`,
    senderUserId: sender,
    text: options.hostText ?? text,
    attachments: [],
    receivedAt: at,
  });
}

function outbound(group: string, session: string, seq: number, content: Record<string, unknown>, at: string) {
  const store = new Database(path.join(folder(group, session), 'outbound.db'));
  store
    .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', ?)`)
    .run(`out-${session}-${seq}`, seq, at, JSON.stringify(content));
  store.close();
}

async function post(url: string, op: string, body: Record<string, unknown>, bearer: string) {
  const response = await fetch(`${url}/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const call = (op: string, body: Record<string, unknown>, bearer = 'token-soul') =>
  post(`${base}/wiki`, op, body, bearer);

function rows() {
  return db.prepare('SELECT * FROM chronicle_handoffs ORDER BY source_key').all() as Record<string, any>[];
}

function runningBackfill(taskId = 'wiki-backfill-t1', runKind = 'backfill') {
  db.prepare(
    `INSERT INTO backfill_segments (segment_key, agent_group_id, session_id, epoch, turn_from, turn_to, first_message_id,
       discussed_at, status, trigger, attempts, task_id, run_agent_group_id, run_session_id, queued_at, started_at, run_kind)
     VALUES ('sess-read:1', 'qa_reading', 'sess-read', 1, 3, 6, 'in-sess-read-5', '2026-11-10T09:00:00.000Z',
       'running', 'manual', 1, ?, 'soul_agent', 'sess-run', ?, ?, ?)`,
  ).run(taskId, NOW.toISOString(), NOW.toISOString(), runKind);
  return { kind: 'backfill', taskId };
}

beforeEach(async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-handoff-'));
  db = openWikiDb(':memory:');
  mode = 'review';
  copies = new Map();
  addSession('qa_reading', 'sess-read');
  inbound('qa_reading', 'sess-read', 1, 'What is an inverted index?', '2026-11-09T09:00:00.000Z');
  outbound('qa_reading', 'sess-read', 1, { text: 'A map from terms to documents.' }, '2026-11-09T09:01:00.000Z');
  outbound('qa_reading', 'sess-read', 2, { sessionReset: true }, '2026-11-09T10:00:00.000Z');
  inbound('qa_reading', 'sess-read', 5, '示例师傅说第三条凳腿刨歪了，让我下周前重做', '2026-11-10T09:00:00.000Z');
  outbound('qa_reading', 'sess-read', 3, { text: '那就先拿边角料练手。' }, '2026-11-10T09:01:00.000Z');
  inbound(
    'qa_reading',
    'sess-read',
    6,
    '同班的示例甲也在做这种凳子',
    '2026-11-10T09:05:00.000Z',
    'telegram:someone-else',
  );
  inbound('qa_reading', 'sess-read', 7, '我送去示例市集的板凳没选上', '2026-11-10T09:10:00.000Z');
  addSession('soul_agent', 'sess-soul');
  inbound('soul_agent', 'sess-soul', 1, '示例乙下周要摆摊卖茶杯了', '2026-11-20T10:00:00.000Z');
  inbound('soul_agent', 'sess-soul', 2, '好，记吧', '2026-11-20T11:00:00.000Z');
  inbound('soul_agent', 'sess-soul', 3, '后来示例丙也来了', '2026-11-20T11:30:00.000Z');
  addSession('qa_other', 'sess-other');
  inbound('qa_other', 'sess-other', 1, '示例辰换了新刨子', '2026-11-19T09:00:00.000Z');
  journal = new Map([
    [
      'sess-soul/in-sess-soul-1',
      {
        senderUserId: OWNER,
        senderIsBot: false,
        receivedAt: '2026-11-20T10:00:00.000Z',
        text: '示例乙下周要摆摊卖茶杯了',
      },
    ],
    [
      'sess-soul/in-sess-soul-2',
      { senderUserId: OWNER, senderIsBot: false, receivedAt: '2026-11-20T11:00:00.000Z', text: '好，记吧' },
    ],
    [
      'sess-soul/in-sess-soul-3',
      { senderUserId: OWNER, senderIsBot: false, receivedAt: '2026-11-20T11:30:00.000Z', text: '后来示例丙也来了' },
    ],
  ]);
  external = createExternal({
    db: () => db,
    isWikiGroup: (group) => group === 'soul_agent',
    agent: {
      runTask: (_group, request) => ({ sessionId: 'sess-run', taskId: request.id, created: true }),
      stopTask: () => undefined,
    },
    query: {
      listTasks: (_g: string, _s: string, filter?: { seriesOrId?: string }) => [
        { id: String(filter?.seriesOrId), seriesId: null, status: 'processing', recurrence: null, content: '{}' },
      ],
    } as never,
  });
  const backfill = createBackfill({
    db: () => db,
    settings: () => ({ on: true, inScope: () => true, nightly: 0, agentGroupId: 'soul_agent' }),
    isWikiGroup: () => true,
    timezone: () => 'UTC',
    agent: { runTask: () => ({ sessionId: 'x', taskId: 'x', created: true }), stopTask: () => undefined },
    query: { listTasks: () => [] },
  });
  const library = new Library(db, () => path.join(fixture.root, 'kb'));
  const identity = (bearer: string) =>
    bearer === 'token-run'
      ? { agentGroupId: 'soul_agent', sessionId: 'sess-run' }
      : bearer === 'token-soul'
        ? { agentGroupId: 'soul_agent', sessionId: 'sess-soul' }
        : bearer === 'token-chronicle'
          ? { agentGroupId: 'chronicle_agent', sessionId: 'sess-chronicle' }
          : null;
  const models = { structuredTurn: async () => ({}) };
  const handler = createWikiServiceHandler({
    resolveBearerIdentity: identity,
    db: () => db,
    library: () => library,
    isWikiGroup: (group) => group === 'soul_agent',
    isOwner: (userId) => userId === OWNER,
    now: () => NOW,
    hostInbound: (sessionId, id) => journal.get(`${sessionId}/${id}`) ?? null,
    hostTextCopy: (location, id) => copies.get(`${location.sessionId}/${id}`) ?? null,
    models,
    backfill,
    external,
    handoffMode: () => mode,
  });
  const pages = createWikiServiceHandler({
    resolveBearerIdentity: identity,
    db: () => db,
    library: () => library,
    isWikiGroup: (group) => group === 'chronicle_agent',
    readOnly: true,
    pathPrefix: WIKI_PAGES_PATH_PREFIX,
    models,
  });
  servers = [http.createServer(handler), http.createServer(pages)];
  const urls: string[] = [];
  for (const server of servers) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    urls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
  [base, pagesBase] = urls as [string, string];
});

afterEach(async () => {
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('handing turns of a backfilled discussion to Chronicle', () => {
  it('records the user turns of its own discussion with the words the Host read, once each', async () => {
    const basis = runningBackfill();
    const turns = [
      { sessionId: 'sess-read', epoch: 1, seq: 5, text: 'words the task made up' },
      { sessionId: 'sess-read', epoch: 1, seq: 7 },
    ];
    const first = await call('note_life_turns', { turns, note: '讲到师傅提的要求、板凳落选', basis }, 'token-run');
    expect(first).toMatchObject({ status: 200, body: { accepted: 2 } });
    const again = await call('note_life_turns', { turns: [turns[0]], note: '再交一次', basis }, 'token-run');
    expect(again.status).toBe(200);
    expect(
      rows().map((row) => [row.source_key, row.status, row.text, row.said_at, row.origin, row.origin_ref, row.note]),
    ).toEqual([
      [
        'wiki:sess-read:1:5',
        'held',
        '示例师傅说第三条凳腿刨歪了，让我下周前重做',
        '2026-11-10T09:00:00.000Z',
        'backfill',
        'sess-read:1',
        '讲到师傅提的要求、板凳落选',
      ],
      [
        'wiki:sess-read:1:7',
        'held',
        '我送去示例市集的板凳没选上',
        '2026-11-10T09:10:00.000Z',
        'backfill',
        'sess-read:1',
        '讲到师傅提的要求、板凳落选',
      ],
    ]);
  });

  it('refuses turns outside its discussion, replies and turns another person wrote, and records none of the call', async () => {
    const basis = runningBackfill();
    const note = '讲到人';
    expect(
      (
        await call(
          'note_life_turns',
          { turns: [{ sessionId: 'sess-read', epoch: 0, seq: 1 }], note, basis },
          'token-run',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          'note_life_turns',
          { turns: [{ sessionId: 'sess-other', epoch: 0, seq: 1 }], note, basis },
          'token-run',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          'note_life_turns',
          { turns: [{ sessionId: 'sess-read', epoch: 1, seq: 3, dir: 'out' }], note, basis },
          'token-run',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          'note_life_turns',
          { turns: [{ sessionId: 'sess-read', epoch: 1, seq: 3 }], note, basis },
          'token-run',
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          'note_life_turns',
          {
            turns: [
              { sessionId: 'sess-read', epoch: 1, seq: 7 },
              { sessionId: 'sess-read', epoch: 1, seq: 6 },
            ],
            note,
            basis,
          },
          'token-run',
        )
      ).status,
    ).toBe(400);
    expect(rows()).toEqual([]);
  });

  it('refuses a supplement task, a comment task and a task id from another run', async () => {
    const turns = [{ sessionId: 'sess-read', epoch: 1, seq: 5 }];
    const supplement = runningBackfill('wiki-backfill-sup', 'supplement');
    expect((await call('note_life_turns', { turns, note: 'x', basis: supplement }, 'token-run')).status).toBe(403);
    expect(
      (
        await call(
          'note_life_turns',
          { turns, note: 'x', basis: { kind: 'suggestion', taskId: 'wiki-suggest-1' } },
          'token-run',
        )
      ).status,
    ).toBe(403);
    db.prepare('DELETE FROM backfill_segments').run();
    const basis = runningBackfill();
    expect((await call('note_life_turns', { turns, note: 'x', basis }, 'token-soul')).status).toBe(403);
    expect(rows()).toEqual([]);
  });
});

describe('the hand-off switch', () => {
  it('answers as usual and records nothing when off, records released when on, and is read on every call', async () => {
    const basis = runningBackfill();
    mode = 'off';
    const off = await call(
      'note_life_turns',
      { turns: [{ sessionId: 'sess-read', epoch: 1, seq: 5 }], note: '讲到师傅', basis },
      'token-run',
    );
    expect(off).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(rows()).toEqual([]);
    expect(
      (
        await call(
          'note_life_turns',
          { turns: [{ sessionId: 'sess-read', epoch: 0, seq: 1 }], note: 'x', basis },
          'token-run',
        )
      ).status,
    ).toBe(403);
    mode = 'on';
    await call(
      'note_life_turns',
      { turns: [{ sessionId: 'sess-read', epoch: 1, seq: 5 }], note: '讲到师傅', basis },
      'token-run',
    );
    expect(rows().map((row) => row.status)).toEqual(['released']);
  });
});

describe('handing turns in from a chat write', () => {
  const agreed = { kind: 'agreed', messageId: 2 };

  it('takes turns of any conversation the caller reads, up to the message the write rests on', async () => {
    const result = await call('note_life_turns', {
      turns: [
        { sessionId: 'sess-read', epoch: 1, seq: 5 },
        { sessionId: 'sess-soul', epoch: 0, seq: 1 },
        { sessionId: 'sess-soul', epoch: 0, seq: 2 },
      ],
      note: '讲到师傅、摆摊',
      basis: agreed,
    });
    expect(result.status).toBe(200);
    expect(rows().map((row) => [row.source_key, row.origin, row.origin_ref])).toEqual([
      ['wiki:sess-read:1:5', 'chat', 'sess-soul:in-sess-soul-2'],
      ['wiki:sess-soul:0:1', 'chat', 'sess-soul:in-sess-soul-2'],
      ['wiki:sess-soul:0:2', 'chat', 'sess-soul:in-sess-soul-2'],
    ]);
  });

  it('takes the words from the Host copy, whatever the session database says now', async () => {
    inbound('soul_agent', 'sess-soul', 0, '容器改写过的话', '2026-11-20T09:40:00.000Z', OWNER, {
      hostText: '示例庚换了木工班',
    });
    const result = await call('note_life_turns', {
      turns: [{ sessionId: 'sess-soul', epoch: 0, seq: 0 }],
      note: '讲到示例庚',
      basis: agreed,
    });
    expect(result.status).toBe(200);
    expect(rows().map((row) => [row.text, row.source_verified])).toEqual([['示例庚换了木工班', 1]]);
  });

  it('refuses a turn whose Host copy has a sender other than the owner, or no text at all', async () => {
    inbound('qa_other', 'sess-other', 2, '示例辛说要来', '2026-11-19T09:10:00.000Z', 'telegram:someone-else');
    inbound('qa_other', 'sess-other', 3, '我说的', '2026-11-19T09:20:00.000Z');
    copies.set('sess-other/in-sess-other-3', {
      ...copies.get('sess-other/in-sess-other-3')!,
      senderUserId: 'telegram:someone-else',
    });
    inbound('qa_other', 'sess-other', 4, '只有图', '2026-11-19T09:30:00.000Z', OWNER, { hostText: '' });
    for (const seq of [2, 3, 4]) {
      const refused = await call('note_life_turns', {
        turns: [{ sessionId: 'sess-other', epoch: 0, seq }],
        note: 'x',
        basis: agreed,
      });
      expect(refused.status).toBe(400);
    }
    expect(rows()).toEqual([]);
  });

  it('refuses a later turn', async () => {
    expect(
      (
        await call('note_life_turns', {
          turns: [{ sessionId: 'sess-soul', epoch: 0, seq: 3 }],
          note: 'x',
          basis: agreed,
        })
      ).status,
    ).toBe(403);
    expect(rows()).toEqual([]);
  });
});

describe('turns the Host has no copy of', () => {
  const agreed = { kind: 'agreed', messageId: 2 };

  it('keeps a forged owner message of another session only as held and unverified, even when the switch is on', async () => {
    mode = 'on';
    inbound('qa_other', 'sess-other', 9, '示例壬说你的榫头松了', '2026-11-19T10:00:00.000Z', OWNER, { copied: false });
    inbound('soul_agent', 'sess-soul', 0, '示例癸下月去爬山', '2026-11-20T09:00:00.000Z');
    const result = await call('note_life_turns', {
      turns: [
        { sessionId: 'sess-other', epoch: 0, seq: 9 },
        { sessionId: 'sess-soul', epoch: 0, seq: 0 },
      ],
      note: '讲到人',
      basis: agreed,
    });
    expect(result.status).toBe(200);
    expect(rows().map((row) => [row.source_key, row.status, row.source_verified])).toEqual([
      ['wiki:sess-other:0:9', 'held', 0],
      ['wiki:sess-soul:0:0', 'released', 1],
    ]);
    const handoffs = wikiChronicleHandoffs(
      () => db,
      () => mode,
    );
    expect(handoffs.released(10).map((turn) => turn.sourceKey)).toEqual(['wiki:sess-soul:0:0']);
    const listed = listHandoffs(db, { status: 'held', limit: 10 });
    expect(listed.unverifiedHeld).toBe(1);
    expect(listed.rows[0]).toMatchObject({
      sourceKey: 'wiki:sess-other:0:9',
      sourceVerified: false,
      textSource: 'session-database-unverified',
      text: '示例壬说你的榫头松了',
    });
    releaseHandoffs(db, { keys: ['wiki:sess-other:0:9'], actor: 'operator' }, NOW);
    expect(handoffs.released(10).map((turn) => turn.sourceKey)).toEqual(['wiki:sess-other:0:9', 'wiki:sess-soul:0:0']);
  });

  it('holds an unverified turn of a backfilled discussion the same way', async () => {
    mode = 'on';
    const basis = runningBackfill();
    inbound('qa_reading', 'sess-read', 8, '示例子退出木工班了', '2026-11-10T09:20:00.000Z', OWNER, { copied: false });
    await call(
      'note_life_turns',
      { turns: [5, 8].map((seq) => ({ sessionId: 'sess-read', epoch: 1, seq })), note: '讲到人', basis },
      'token-run',
    );
    expect(rows().map((row) => [row.source_key, row.status, row.source_verified])).toEqual([
      ['wiki:sess-read:1:5', 'released', 1],
      ['wiki:sess-read:1:8', 'held', 0],
    ]);
  });
});

describe('handing turns in from a Lody task', () => {
  const token = () => issueToken(db, { label: 'Lody', actor: 'operator' }, NOW).token;
  function handIn(
    requestId: string,
    extra: { id: string; index: number; role: 'user' | 'assistant'; author: string; text: string; at: string }[] = [],
  ) {
    const { ingest } = recordIngest(
      db,
      token(),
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
          {
            id: 't-req',
            index: 3,
            role: 'user',
            author: 'You',
            text: 'Record this in the wiki.',
            at: '2026-11-20T08:40:00Z',
          },
          ...extra,
        ],
      },
      NOW,
    );
    external.tick(NOW);
    const row = db.prepare('SELECT task_id FROM external_ingests WHERE id = ?').get(ingest.ingestId) as {
      task_id: string;
    };
    return { ingestId: ingest.ingestId, basis: { kind: 'external', taskId: row.task_id } };
  }

  it('records the user turns of its own snapshot and refuses the other assistant, a missing position and Pinejay turns', async () => {
    const { ingestId, basis } = handIn('lody-req-0001');
    expect((await call('note_life_turns', { positions: [1], note: 'x', basis }, 'token-run')).status).toBe(400);
    expect((await call('note_life_turns', { positions: [9], note: 'x', basis }, 'token-run')).status).toBe(404);
    expect(
      (
        await call(
          'note_life_turns',
          { turns: [{ sessionId: 'sess-read', epoch: 1, seq: 5 }], note: 'x', basis },
          'token-run',
        )
      ).status,
    ).toBe(400);
    expect(
      (await call('note_life_turns', { positions: [0], note: '讲到师傅对选料的意见', basis }, 'token-run')).status,
    ).toBe(200);
    expect(
      rows().map((row) => [row.source_key.replace(/xs_\w+/, 'xs'), row.text, row.said_at, row.origin, row.origin_ref]),
    ).toEqual([['lody:xs:0', '示例师傅让我改做示例矮凳', '2026-11-20T08:00:00.000Z', 'external', ingestId]]);
  });

  it('does not add a turn again from a newer snapshot of the same Lody session', async () => {
    const first = handIn('lody-req-0001');
    await call('note_life_turns', { positions: [0], note: '讲到师傅', basis: first.basis }, 'token-run');
    db.prepare(`UPDATE external_ingests SET status = 'done' WHERE id = ?`).run(first.ingestId);
    const second = handIn('lody-req-0002', [
      { id: 't-3', index: 4, role: 'user', author: 'You', text: '示例己的板凳也没选上', at: '2026-11-20T09:00:00Z' },
    ]);
    expect(
      (await call('note_life_turns', { positions: [0, 3], note: '讲到师傅、同班', basis: second.basis }, 'token-run'))
        .status,
    ).toBe(200);
    expect(
      rows()
        .map((row) => row.text)
        .sort(),
    ).toEqual(['示例师傅让我改做示例矮凳', '示例己的板凳也没选上'].sort());
  });

  it('refuses the turn the snapshot records as the request, by its id, and takes the other user turns', async () => {
    const { basis } = handIn('lody-req-0001', [
      {
        id: 't-3',
        index: 4,
        role: 'user',
        author: 'You',
        text: 'Record this in the wiki.',
        at: '2026-11-20T09:00:00Z',
      },
    ]);
    const refused = await call('note_life_turns', { positions: [2], note: 'x', basis }, 'token-run');
    expect(refused).toMatchObject({ status: 400, body: { code: 'request-turn' } });
    expect((await call('note_life_turns', { positions: [0, 2], note: 'x', basis }, 'token-run')).status).toBe(400);
    expect(rows()).toEqual([]);
    expect((await call('note_life_turns', { positions: [0], note: '讲到师傅', basis }, 'token-run')).status).toBe(200);
    expect((await call('note_life_turns', { positions: [3], note: '讲到要记下', basis }, 'token-run')).status).toBe(
      200,
    );
    expect(rows().map((row) => row.text)).toEqual(['示例师傅让我改做示例矮凳', 'Record this in the wiki.']);
  });

  it('revokes its turns when the ingest is undone, so Chronicle withdraws the written ones', async () => {
    mode = 'on';
    const { ingestId, basis } = handIn('lody-req-0001', [
      { id: 't-3', index: 4, role: 'user', author: 'You', text: '示例丙也报了这个市集', at: '2026-11-20T09:00:00Z' },
    ]);
    await call('note_life_turns', { positions: [0, 3], note: '讲到师傅', basis }, 'token-run');
    const handoffs = wikiChronicleHandoffs(
      () => db,
      () => mode,
    );
    const [written] = handoffs.released(10);
    handoffs.markWritten(written!.sourceKey, 41, NOW);
    db.prepare(`UPDATE external_ingests SET status = 'done' WHERE id = ?`).run(ingestId);
    expect(revertIngest(db, ingestId, 'operator', NOW).handoffsRevoked).toBe(2);
    expect(rows().map((row) => row.status)).toEqual(['revoked', 'revoked']);
    expect(handoffs.released(10)).toEqual([]);
    expect(handoffs.pendingRetractions(10)).toEqual([{ sourceKey: written!.sourceKey, fragmentId: 41 }]);
    handoffs.markRetracted(written!.sourceKey, NOW);
    expect(handoffs.pendingRetractions(10)).toEqual([]);
  });
});

describe('what Chronicle sees and the operator does', () => {
  it('retracts a fragment whose handoff was dropped while Chronicle was writing it', async () => {
    mode = 'on';
    const basis = runningBackfill();
    await call(
      'note_life_turns',
      { turns: [{ sessionId: 'sess-read', epoch: 1, seq: 5 }], note: '相关', basis },
      'token-run',
    );
    const handoffs = wikiChronicleHandoffs(
      () => db,
      () => mode,
    );
    const { sourceKey } = handoffs.released(1)[0]!;
    dropHandoffs(db, { keys: [sourceKey], actor: 'operator' }, NOW);
    expect(handoffs.pendingRetractions(1)).toEqual([]);
    handoffs.markWritten(sourceKey, 42, NOW);
    expect(handoffs.pendingRetractions(1)).toEqual([{ sourceKey, fragmentId: 42 }]);
    handoffs.markRetracted(sourceKey, NOW);
    expect(handoffs.pendingRetractions(1)).toEqual([]);
    expect(listHandoffs(db, { limit: 1 }).rows[0]).toMatchObject({ status: 'dropped', fragmentId: 42 });
  });

  it('releases held turns, drops them before they are written and keeps written ones', async () => {
    const basis = runningBackfill();
    await call(
      'note_life_turns',
      { turns: [5, 7].map((seq) => ({ sessionId: 'sess-read', epoch: 1, seq })), note: '讲到人', basis },
      'token-run',
    );
    const handoffs = wikiChronicleHandoffs(
      () => db,
      () => mode,
    );
    expect(handoffs.released(10)).toEqual([]);
    expect(releaseHandoffs(db, { keys: ['wiki:sess-read:1:5'], actor: 'operator' }, NOW).released).toEqual([
      'wiki:sess-read:1:5',
    ]);
    expect(handoffs.released(10)).toEqual([
      {
        sourceKey: 'wiki:sess-read:1:5',
        text: '示例师傅说第三条凳腿刨歪了，让我下周前重做',
        saidAt: '2026-11-10T09:00:00.000Z',
      },
    ]);
    handoffs.markWritten('wiki:sess-read:1:5', 12, NOW);
    expect(() => dropHandoffs(db, { keys: ['wiki:sess-read:1:5'], actor: 'operator' }, NOW)).toThrow(/written/);
    expect(() => releaseHandoffs(db, { keys: ['wiki:sess-read:1:5'], actor: 'operator' }, NOW)).toThrow(/written/);
    dropHandoffs(db, { keys: ['wiki:sess-read:1:7'], actor: 'operator' }, NOW);
    expect(releaseHandoffs(db, { all: true, actor: 'operator' }, NOW).released).toEqual([]);
    const listed = listHandoffs(db, { limit: 10 });
    expect(listed.counts).toEqual({ written: 1, dropped: 1 });
    expect(listed.rows.find((row) => row.sourceKey === 'wiki:sess-read:1:5')).toMatchObject({
      status: 'written',
      fragmentId: 12,
    });
  });
});

describe('the read-only page service', () => {
  it('lets a Chronicle agent list and read pages, and refuses every write, source read and hand-off', async () => {
    expect((await post(`${pagesBase}/wiki-pages`, 'list_pages', {}, 'token-chronicle')).status).toBe(200);
    expect((await post(`${pagesBase}/wiki-pages`, 'read_page', { pageId: 'pg_none' }, 'token-chronicle')).status).toBe(
      404,
    );
    for (const op of [
      'create_page',
      'write_section',
      'cite',
      'set_related',
      'note_life_turns',
      'read_conversation',
      'search_library',
    ]) {
      const refused = await post(
        `${pagesBase}/wiki-pages`,
        op,
        { basis: { kind: 'agreed', messageId: 1 } },
        'token-chronicle',
      );
      expect(refused).toMatchObject({ status: 403, body: { code: 'read-only' } });
    }
    expect((await post(`${pagesBase}/wiki-pages`, 'list_pages', {}, 'token-soul')).status).toBe(403);
    expect((await call('list_pages', {}, 'token-chronicle')).status).toBe(403);
  });

  it('names the same two Chronicle agents as Chronicle does', () => {
    expect([...WIKI_PAGE_READER_GROUP_IDS]).toEqual([CHRONICLE_AGENT_GROUP_ID, CHRONICLE_WEB_AGENT_GROUP_ID]);
  });
});
