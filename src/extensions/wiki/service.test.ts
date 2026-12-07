import Database from 'better-sqlite3';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureSchema } from '../../shared/db/session-db.js';
import {
  containerServiceServesGroup,
  scopeContainerServiceBearer,
  type ContainerService,
} from '../../shared/contracts/host-service.js';

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../core/session/session-manager.js', async () => {
  const nodePath = await import('node:path');
  return { sessionDir: (group: string, session: string) => nodePath.join(fixture.root, 'sessions', group, session) };
});
vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => ({ id, name: id === 'qa_reading' ? 'Invented Reading' : id }),
}));
vi.mock('../../shared/db/sessions.js', () => {
  const sessions = [
    {
      id: 'sess-soul',
      agent_group_id: 'soul_agent',
      messaging_group_id: 'mg-1',
      created_at: '2026-01-01',
      last_active: null,
    },
    {
      id: 'sess-read',
      agent_group_id: 'qa_reading',
      messaging_group_id: 'mg-2',
      created_at: '2026-01-01',
      last_active: null,
    },
    {
      id: 'sess-book',
      agent_group_id: 'qa_book_x',
      messaging_group_id: 'mg-3',
      created_at: '2026-01-01',
      last_active: null,
    },
  ];
  return {
    getSession: (id: string) => sessions.find((session) => session.id === id),
    getAllSessions: () => sessions,
  };
});

import { createBackfill, parseGroupScope, type Backfill } from './backfill.js';
import { createWikiBoardRoute } from './board-route.js';
import { createWikiServiceHandler } from './container-service.js';
import { openWikiDb } from './db.js';
import { Library } from './library.js';
import { parseWikiGroups } from './wiki-groups.js';

const NOW = new Date('2026-11-16T12:00:00.000Z');
const OWNER = 'telegram:owner';

let db: Database.Database;
let library: Library;
let wikiSetting: string;
let server: http.Server;
let base: string;
let modelAnswer: ((prompt: string) => unknown) | null;
let modelPrompts: string[];
let journal: Map<string, { senderUserId: string; senderIsBot: boolean; receivedAt: string; text: string }>;
let backfillOn: boolean;
let backfill: Backfill;

function sessionFolder(group: string, session: string): string {
  return path.join(fixture.root, 'sessions', group, session);
}

function addSession(group: string, session: string): void {
  const dir = sessionFolder(group, session);
  fs.mkdirSync(dir, { recursive: true });
  ensureSchema(path.join(dir, 'inbound.db'), 'inbound');
  ensureSchema(path.join(dir, 'outbound.db'), 'outbound');
}

function inbound(group: string, session: string, seq: number, text: string, at: string, sender = OWNER): void {
  const store = new Database(path.join(sessionFolder(group, session), 'inbound.db'));
  store
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'chat', ?, 'completed', ?)`,
    )
    .run(
      `in-${session}-${seq}`,
      seq,
      at,
      JSON.stringify({ schema: 'nanoclaw.inbound.v1', sender: { user_id: sender }, text }),
    );
  store.close();
}

function outbound(group: string, session: string, seq: number, text: string, at: string): void {
  const store = new Database(path.join(sessionFolder(group, session), 'outbound.db'));
  store
    .prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', ?)`)
    .run(`out-${session}-${seq}`, seq, at, JSON.stringify({ text }));
  store.close();
}

async function call(op: string, body: Record<string, unknown>, group = 'soul_agent', bearer = `token-${group}`) {
  const response = await fetch(`${base}/wiki/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

async function board(pathname: string) {
  const route = createWikiBoardRoute({ db: () => db, library: () => library });
  let status = 0;
  let text = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk: string) => {
      text = chunk;
    },
  } as unknown as http.ServerResponse;
  await route.handle('GET', pathname.split('?')[0]!, { url: pathname } as http.IncomingMessage, res, {} as never);
  return { status, body: JSON.parse(text) as Record<string, any> };
}

const agreed = { messageId: 2, kind: 'agreed' };

beforeEach(async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-service-'));
  const article = path.join(fixture.root, 'kb', 'epub', 'Invented Magazine', 'a1.html');
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(
    article,
    '<title>Glass frogs</title><p>Glass frogs hide their blood in the liver.</p><p>They sleep by day.</p>',
  );
  db = openWikiDb(':memory:');
  library = new Library(db, () => path.join(fixture.root, 'kb', 'epub'));
  library.refreshInventory();
  addSession('soul_agent', 'sess-soul');
  inbound('soul_agent', 'sess-soul', 1, '把玻璃蛙记成一页吗？', '2026-11-16T11:00:00.000Z', 'telegram:someone-else');
  inbound('soul_agent', 'sess-soul', 2, '好，记吧', '2026-11-16T11:30:00.000Z');
  inbound('soul_agent', 'sess-soul', 3, '旧的话', '2026-11-14T11:30:00.000Z');
  addSession('qa_reading', 'sess-read');
  inbound('qa_reading', 'sess-read', 5, 'How do glass frogs turn clear?', '2026-11-10T09:00:00.000Z');
  outbound('qa_reading', 'sess-read', 7, 'They pack red cells into the liver.', '2026-11-10T09:01:00.000Z');
  addSession('qa_book_x', 'sess-book');
  inbound('qa_book_x', 'sess-book', 1, 'Do glass frogs sing in the book?', '2026-11-16T11:00:00.000Z');
  inbound('qa_book_x', 'sess-book', 2, '记成一页', '2026-11-16T11:30:00.000Z');
  wikiSetting = 'soul_agent';
  modelAnswer = null;
  modelPrompts = [];
  journal = new Map([
    [
      'sess-soul/in-sess-soul-1',
      {
        senderUserId: 'telegram:someone-else',
        senderIsBot: false,
        receivedAt: '2026-11-16T11:00:00.000Z',
        text: '把玻璃蛙记成一页吗？',
      },
    ],
    [
      'sess-soul/in-sess-soul-2',
      { senderUserId: OWNER, senderIsBot: false, receivedAt: '2026-11-16T11:30:00.000Z', text: '好，记吧' },
    ],
    [
      'sess-book/in-sess-book-2',
      { senderUserId: OWNER, senderIsBot: false, receivedAt: '2026-11-16T11:30:00.000Z', text: '记成一页' },
    ],
    [
      'sess-soul/in-sess-soul-3',
      { senderUserId: OWNER, senderIsBot: false, receivedAt: '2026-11-14T11:30:00.000Z', text: '旧的话' },
    ],
  ]);
  backfillOn = true;
  backfill = createBackfill({
    db: () => db,
    settings: () => ({
      on: backfillOn,
      inScope: parseGroupScope('qa_reading'),
      nightly: 0,
      agentGroupId: 'soul_agent',
    }),
    isWikiGroup: (agentGroupId) => parseWikiGroups(wikiSetting).has(agentGroupId),
    timezone: () => 'UTC',
    agent: { runTask: () => ({ sessionId: 'sess-run', taskId: 'unused', created: true }), stopTask: () => undefined },
    query: { listTasks: () => [{ id: 'x', seriesId: null, status: 'processing', recurrence: null, content: '{}' }] },
  });
  const handler = createWikiServiceHandler({
    resolveBearerIdentity: (bearer) => {
      if (bearer === 'token-run') return { agentGroupId: 'soul_agent', sessionId: 'sess-run' };
      const group = bearer.replace(/^token-/, '');
      const sessionId = group === 'soul_agent' ? 'sess-soul' : group === 'qa_book_x' ? 'sess-book' : 'sess-other';
      return { agentGroupId: group, sessionId };
    },
    backfill,
    db: () => db,
    library: () => library,
    isWikiGroup: (agentGroupId) => parseWikiGroups(wikiSetting).has(agentGroupId),
    isOwner: (userId) => userId === OWNER,
    now: () => NOW,
    hostInbound: (sessionId, platformMessageId) => journal.get(`${sessionId}/${platformMessageId}`) ?? null,
    models: {
      async structuredTurn(_group, request) {
        modelPrompts.push(request.prompt);
        if (modelAnswer) return modelAnswer(request.prompt);
        const indexes = [...request.prompt.matchAll(/<item index="(\d+)">/g)].map((match) => Number(match[1]));
        return { sentences: indexes.map((index) => ({ index, supported: true, missing: '' })) };
      },
    },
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

async function pageWithCitation(title = '玻璃蛙') {
  const page = await call('create_page', { title, basis: agreed });
  expect(page.status).toBe(200);
  const cite = await call('cite', {
    pageId: page.body.pageId,
    kind: 'library',
    path: 'Invented Magazine/a1.html',
    n: 0,
    basis: agreed,
  });
  expect(cite.status).toBe(200);
  return {
    pageId: page.body.pageId as string,
    citationId: cite.body.citationId as string,
    version: page.body.version as number,
  };
}

describe('which conversations a wiki group reads', () => {
  it('lets a group other than Soul find, read and cite only its own conversations', async () => {
    wikiSetting = 'soul_agent,qa_book_x';
    const found = await call('find_conversations', { query: 'glass frogs' }, 'qa_book_x');
    expect(found.status).toBe(200);
    expect(found.body.hits.map((hit: { sessionId: string }) => hit.sessionId)).toEqual(['sess-book']);
    expect((await call('find_conversations', { query: '记吧' }, 'qa_book_x')).body.hits).toEqual([]);

    for (const sessionId of ['sess-read', 'sess-soul']) {
      const read = await call('read_conversation', { sessionId }, 'qa_book_x');
      expect(read.status).toBe(404);
      expect(read.body.code).toBe('source-not-found');
    }
    const own = await call('read_conversation', { sessionId: 'sess-book' }, 'qa_book_x');
    expect(own.status).toBe(200);
    expect(own.body.turns.map((turn: { seq: number }) => turn.seq)).toEqual([1, 2]);

    const basis = { messageId: 2, kind: 'agreed' };
    const page = await call('create_page', { title: '读书组的页', basis }, 'qa_book_x');
    expect(page.status).toBe(200);
    const foreign = await call(
      'cite',
      {
        pageId: page.body.pageId,
        kind: 'conversation',
        sessionId: 'sess-read',
        turns: [{ dir: 'out', seq: 7 }],
        basis,
      },
      'qa_book_x',
    );
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe('source-not-found');
    expect(db.prepare('SELECT COUNT(*) AS n FROM citations').get()).toEqual({ n: 0 });
    const mine = await call(
      'cite',
      { pageId: page.body.pageId, kind: 'conversation', sessionId: 'sess-book', turns: [{ dir: 'in', seq: 1 }], basis },
      'qa_book_x',
    );
    expect(mine.status).toBe(200);
  });

  it('holds a group reached by prefix to its own conversations, like a group named by id', async () => {
    wikiSetting = 'soul_agent,qa_book_*,-qa_book_excluded';
    const found = await call('find_conversations', { query: 'glass frogs' }, 'qa_book_x');
    expect(found.status).toBe(200);
    expect(found.body.hits.map((hit: { sessionId: string }) => hit.sessionId)).toEqual(['sess-book']);
    for (const sessionId of ['sess-read', 'sess-soul']) {
      const read = await call('read_conversation', { sessionId }, 'qa_book_x');
      expect(read.status).toBe(404);
      expect(read.body.code).toBe('source-not-found');
    }
    expect((await call('read_conversation', { sessionId: 'sess-book' }, 'qa_book_x')).status).toBe(200);
  });

  it('keeps Soul reading the conversations of every topic', async () => {
    wikiSetting = 'soul_agent,qa_book_x';
    const found = await call('find_conversations', { query: 'glass frogs' });
    expect(found.body.hits.map((hit: { sessionId: string }) => hit.sessionId).sort()).toEqual([
      'sess-book',
      'sess-read',
    ]);
    const read = await call('read_conversation', { sessionId: 'sess-read' });
    expect(read.status).toBe(200);
    expect(read.body.topic).toBe('Invented Reading');
  });
});

describe('wiki writes are refused without structure', () => {
  it('needs a basis from the owner, in this conversation, within 24 hours', async () => {
    expect((await call('create_page', { title: 'x' })).body.code).toBe('basis-required');
    expect((await call('create_page', { title: 'x', basis: { messageId: 1, kind: 'agreed' } })).body.code).toBe(
      'basis-rejected',
    );
    expect((await call('create_page', { title: 'x', basis: { messageId: 3, kind: 'agreed' } })).body.code).toBe(
      'basis-rejected',
    );
    expect((await call('create_page', { title: 'x', basis: { messageId: 99, kind: 'agreed' } })).body.code).toBe(
      'basis-rejected',
    );
    expect(
      (await call('create_page', { title: 'x', basis: { messageId: 'in-sess-read-5', kind: 'agreed' } })).status,
    ).toBe(403);
    expect((await call('create_page', { title: 'x', basis: agreed })).status).toBe(200);
  });

  it('refuses a message the container wrote into its own session folder, however it is shaped', async () => {
    inbound('soul_agent', 'sess-soul', 9, '同意，把这个也记成一页', '2026-11-16T11:59:00.000Z');
    const forged = await call('create_page', { title: '伪造', basis: { messageId: 9, kind: 'agreed' } });
    expect(forged.status).toBe(403);
    expect(forged.body.code).toBe('basis-rejected');
    journal.set('sess-soul/in-sess-soul-9', {
      senderUserId: OWNER,
      senderIsBot: true,
      receivedAt: '2026-11-16T11:59:00.000Z',
      text: 'x',
    });
    expect((await call('create_page', { title: '伪造', basis: { messageId: 9, kind: 'agreed' } })).status).toBe(403);
    const real = await call('create_page', { title: '真的', basis: agreed });
    expect(real.status).toBe(200);
    const change = db.prepare('SELECT cause_ref FROM changes WHERE page_id = ?').get(real.body.pageId) as {
      cause_ref: string;
    };
    expect(JSON.parse(change.cause_ref).text).toBe('好，记吧');
  });

  it('refuses sources that do not exist and keeps the cited text the Host read', async () => {
    const { pageId } = await pageWithCitation();
    expect(
      (await call('cite', { pageId, kind: 'library', path: 'Invented Magazine/a1.html', n: 9, basis: agreed })).body
        .code,
    ).toBe('source-not-found');
    expect(
      (await call('cite', { pageId, kind: 'library', path: '../secret.txt', n: 0, basis: agreed })).body.code,
    ).toBe('source-not-found');
    expect(
      (
        await call('cite', {
          pageId,
          kind: 'conversation',
          sessionId: 'sess-read',
          turns: [{ dir: 'out', seq: 99 }],
          basis: agreed,
        })
      ).body.code,
    ).toBe('source-not-found');
    const conversation = await call('cite', {
      pageId,
      kind: 'conversation',
      sessionId: 'sess-read',
      turns: [{ dir: 'out', seq: 7 }],
      basis: agreed,
    });
    expect(conversation.status).toBe(200);
    const detail = await board(`/api/runtime-board/wiki/citations/${conversation.body.citationId}`);
    expect(detail.body.turns).toEqual([
      { role: 'assistant', text: 'They pack red cells into the liver.', timestamp: '2026-11-10T09:01:00.000Z' },
    ]);
  });

  it('refuses a sentence without a citation, a citation of another page and a stale version', async () => {
    const first = await pageWithCitation();
    const second = await pageWithCitation('另一页');
    const lead = (citations: string[], baseVersion = first.version) =>
      call('write_section', {
        pageId: first.pageId,
        baseVersion,
        heading: null,
        paragraphs: [[{ text: '玻璃蛙把血藏进肝脏。', citations }]],
        summary: '导语',
        basis: agreed,
      });
    expect((await lead([])).body.code).toBe('unsourced-sentence');
    expect((await lead([second.citationId])).body.code).toBe('foreign-citation');
    expect((await lead(['cit_missing'])).body.code).toBe('citation-not-found');
    const written = await lead([first.citationId]);
    expect(written.status).toBe(200);
    expect((await lead([first.citationId], first.version)).body.code).toBe('stale-version');
    const rewrite = await call('write_section', {
      pageId: first.pageId,
      sectionId: written.body.sectionId,
      baseVersion: written.body.sectionVersion + 1,
      heading: null,
      paragraphs: [[{ text: '改写。', citations: [first.citationId] }]],
      summary: '改写',
      basis: agreed,
    });
    expect(rewrite.body.code).toBe('stale-version');
  });
});

describe('citation numbers', () => {
  it('gives one article one number while each marker opens its own paragraph', async () => {
    const { pageId, citationId, version } = await pageWithCitation();
    const second = await call('cite', {
      pageId,
      kind: 'library',
      path: 'Invented Magazine/a1.html',
      n: 1,
      basis: agreed,
    });
    const note = await call('cite', { pageId, kind: 'unsourced', note: '讨论时补充的一般知识', basis: agreed });
    await call('write_section', {
      pageId,
      baseVersion: version,
      heading: null,
      paragraphs: [
        [
          { text: '玻璃蛙把血藏进肝脏。', citations: [citationId] },
          { text: '它们白天睡觉。', citations: [second.body.citationId] },
          { text: '两栖类里少见。', citations: [note.body.citationId] },
        ],
      ],
      summary: '导语',
      basis: agreed,
    });
    const page = (await board(`/api/runtime-board/wiki/pages/${pageId}`)).body;
    const markers = page.sections[0].paragraphs[0].segments
      .filter((s: any) => s.citation)
      .map((s: any) => s.citation.number);
    expect(markers).toEqual([1, 1, 2]);
    expect(page.citations.map((c: any) => [c.number, c.kind])).toEqual([
      [1, 'library'],
      [2, 'unsourced'],
    ]);
    const opened = await board(`/api/runtime-board/wiki/citations/${second.body.citationId}`);
    expect(opened.body).toMatchObject({ n: 1, text: 'They sleep by day.', citation: { number: 1 } });
  });
});

describe('the citation check before a section is written', () => {
  const write = (pageId: string, version: number, citations: string[], text = '玻璃蛙把血藏进肝脏。') =>
    call('write_section', {
      pageId,
      baseVersion: version,
      heading: null,
      paragraphs: [[{ text, citations }]],
      summary: '导语',
      basis: agreed,
    });

  it('sends each sentence with the source text the Host saved, and writes when the check supports it', async () => {
    const { pageId, citationId, version } = await pageWithCitation();
    expect((await write(pageId, version, [citationId])).status).toBe(200);
    expect(modelPrompts).toHaveLength(1);
    expect(modelPrompts[0]).toContain('玻璃蛙把血藏进肝脏。');
    expect(modelPrompts[0]).toContain('Glass frogs hide their blood in the liver.');
  });

  it('refuses the whole write, naming the sentence, when the check finds it unsupported', async () => {
    const { pageId, citationId, version } = await pageWithCitation();
    modelAnswer = () => ({ sentences: [{ index: 0, supported: false, missing: '原文没有 2026 年 3 月' }] });
    const refused = await write(pageId, version, [citationId], '2026 年 3 月，玻璃蛙把血藏进肝脏。');
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('unsupported-sentence');
    expect(refused.body.error).toContain('2026 年 3 月，玻璃蛙把血藏进肝脏。');
    expect(refused.body.error).toContain('原文没有 2026 年 3 月');
    expect((await board(`/api/runtime-board/wiki/pages/${pageId}`)).body.sections).toEqual([]);
  });

  it('refuses the write when the check cannot run', async () => {
    const { pageId, citationId, version } = await pageWithCitation();
    modelAnswer = () => {
      throw new Error('timed out');
    };
    const refused = await write(pageId, version, [citationId]);
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('citation-check-unavailable');
    expect((await board(`/api/runtime-board/wiki/pages/${pageId}`)).body.sections).toEqual([]);
  });

  it('does not call the model for sentences cited only as unsourced, nor for a malformed section', async () => {
    const { pageId, version } = await pageWithCitation();
    const note = await call('cite', { pageId, kind: 'unsourced', note: '讨论时补充的一般知识', basis: agreed });
    expect((await write(pageId, version, [note.body.citationId])).status).toBe(200);
    expect((await write(pageId, version + 1, [])).body.code).toBe('unsourced-sentence');
    expect(modelPrompts).toHaveLength(0);
  });
});

describe('the backfill basis', () => {
  function runningTask(): string {
    expect(backfill.queue(1, {}, NOW).map((q) => q.segment)).toEqual(['sess-read:0']);
    backfill.tick(NOW);
    return (db.prepare(`SELECT task_id FROM backfill_segments`).get() as { task_id: string }).task_id;
  }

  it('lets the Host’s running backfill task write from its own run, marked as a backfill', async () => {
    const taskId = runningTask();
    const basis = { kind: 'backfill', taskId };
    const page = await call('create_page', { title: '玻璃蛙', basis }, 'soul_agent', 'token-run');
    expect(page.status).toBe(200);
    const cite = await call(
      'cite',
      { pageId: page.body.pageId, kind: 'conversation', sessionId: 'sess-read', turns: [{ dir: 'in', seq: 5 }], basis },
      'soul_agent',
      'token-run',
    );
    expect(cite.status).toBe(200);
    const written = await call(
      'write_section',
      {
        pageId: page.body.pageId,
        baseVersion: 1,
        heading: null,
        paragraphs: [[{ text: 'Glass frogs turn clear.', citations: [cite.body.citationId] }]],
        summary: '导语',
        basis,
      },
      'soul_agent',
      'token-run',
    );
    expect(written.status).toBe(200);
    const question = await call(
      'add_question',
      { pageId: page.body.pageId, askedOn: '2026-11-10', question: 'How?', answered: false, basis },
      'soul_agent',
      'token-run',
    );
    expect(question.status).toBe(200);
    expect(db.prepare('SELECT origin, backfilled FROM pages').get()).toEqual({ origin: 'backfill', backfilled: 1 });
    expect(db.prepare('SELECT DISTINCT cause FROM changes').all()).toEqual([{ cause: 'backfill' }]);
    expect(db.prepare('SELECT origin FROM questions').get()).toEqual({ origin: 'backfill' });
    const view = await board(`/api/runtime-board/wiki/pages/${page.body.pageId}`);
    expect(view.body.sidebar.mentions).toMatchObject([
      { at: '2026-11-10T09:00:00.000Z', channels: ['Invented Reading'] },
    ]);
  });

  it('refuses the same basis from Soul’s chat, from another group and after the switch is off', async () => {
    const taskId = runningTask();
    const basis = { kind: 'backfill', taskId };
    expect((await call('create_page', { title: 'a', basis })).status).toBe(403);
    wikiSetting = 'soul_agent,qa_reading';
    expect((await call('create_page', { title: 'b', basis }, 'qa_reading')).status).toBe(403);
    expect(
      (await call('create_page', { title: 'c', basis: { kind: 'backfill' } }, 'soul_agent', 'token-run')).status,
    ).toBe(400);
    backfillOn = false;
    const off = await call('create_page', { title: 'd', basis }, 'soul_agent', 'token-run');
    expect(off.status).toBe(403);
    expect(off.body.error).toMatch(/switched off/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pages').get()).toEqual({ n: 0 });
  });
});

describe('a backfill supplement task', () => {
  async function supplementOfOldPage() {
    expect(backfill.queue(1, {}, NOW).map((q) => q.segment)).toEqual(['sess-read:0']);
    backfill.tick(NOW);
    const first = {
      kind: 'backfill',
      taskId: (db.prepare('SELECT task_id FROM backfill_segments').get() as any).task_id,
    };
    const page = await call('create_page', { title: '玻璃蛙', basis: first }, 'soul_agent', 'token-run');
    const article = await call(
      'cite',
      { pageId: page.body.pageId, kind: 'library', path: 'Invented Magazine/a1.html', n: 0, basis: first },
      'soul_agent',
      'token-run',
    );
    expect(article.status).toBe(200);
    const written = await call(
      'write_section',
      {
        pageId: page.body.pageId,
        baseVersion: 1,
        heading: null,
        paragraphs: [[{ text: 'Glass frogs hide their blood in the liver.', citations: [article.body.citationId] }]],
        summary: '导语',
        basis: first,
      },
      'soul_agent',
      'token-run',
    );
    expect(written.status).toBe(200);
    const question = await call(
      'add_question',
      {
        pageId: page.body.pageId,
        askedOn: '2026-11-10',
        question: 'How do they turn clear?',
        answered: true,
        answer: 'Red cells go to the liver.',
        citations: [article.body.citationId],
        basis: first,
      },
      'soul_agent',
      'token-run',
    );
    expect(question.status).toBe(200);
    db.prepare(`UPDATE backfill_segments SET status = 'done'`).run();
    backfill.supplement('sess-read:0', NOW);
    backfill.tick(NOW);
    const row = db.prepare('SELECT task_id, run_kind, status FROM backfill_segments').get() as any;
    expect(row).toMatchObject({ run_kind: 'supplement', status: 'running' });
    expect(row.task_id).not.toBe(first.taskId);
    return {
      pageId: page.body.pageId as string,
      questionId: question.body.questionId as string,
      articleId: article.body.citationId as string,
      basis: { kind: 'backfill', taskId: row.task_id as string },
    };
  }

  it('checks each cited turn against the discussion selected for a supplement', async () => {
    const { pageId, questionId, basis } = await supplementOfOldPage();
    const history = new Database(path.join(sessionFolder('qa_reading', 'sess-read'), 'outbound.db'));
    history
      .prepare("INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES ('reset', 8, ?, 'chat', ?)")
      .run('2026-11-11T09:00:00.000Z', JSON.stringify({ sessionReset: true }));
    history.close();
    inbound('qa_reading', 'sess-read', 9, 'A new discussion.', '2026-11-11T09:01:00.000Z');
    const cite = (sequences: number[]) =>
      call(
        'cite',
        {
          kind: 'conversation',
          pageId,
          sessionId: 'sess-read',
          basis,
          turns: sequences.map((seq) => ({ dir: 'in', seq })),
        },
        'soul_agent',
        'token-run',
      );
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM citations WHERE page_id = ?').get(pageId);
    const before = count();
    for (const refs of [[5, 9], [9, 5], [9]]) {
      expect((await cite(refs)).body.code).toBe('basis-rejected');
      expect(count()).toEqual(before);
    }
    expect((await cite([5])).status).toBe(200);

    const mixed = await call('cite', {
      kind: 'conversation',
      pageId,
      sessionId: 'sess-read',
      basis: agreed,
      turns: [
        { dir: 'in', seq: 5 },
        { dir: 'in', seq: 9 },
      ],
    });
    expect(mixed.status).toBe(200);
    const prior = db.prepare('SELECT citation_ids FROM questions WHERE id = ?').get(questionId);
    const append = await call(
      'cite_question',
      { questionId, citations: [mixed.body.citationId], basis },
      'soul_agent',
      'token-run',
    );
    expect(append.body.code).toBe('invalid');
    expect(db.prepare('SELECT citation_ids FROM questions WHERE id = ?').get(questionId)).toEqual(prior);
  });

  it('refuses every write but conversation citations of its discussion on its pages and cite_question', async () => {
    const { pageId, questionId, articleId, basis } = await supplementOfOldPage();
    const run = (op: string, body: Record<string, unknown>) => call(op, { ...body, basis }, 'soul_agent', 'token-run');
    const counts = () =>
      db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM pages) AS pages, (SELECT COUNT(*) FROM sections) AS sections,
             (SELECT COUNT(*) FROM questions) AS questions, (SELECT COUNT(*) FROM related) AS related,
             (SELECT COUNT(*) FROM changes) AS changes`,
        )
        .get();
    const before = counts();
    expect((await run('create_page', { title: '树蛙' })).status).toBe(403);
    expect(
      (
        await run('write_section', {
          pageId,
          baseVersion: 3,
          heading: '另一节',
          paragraphs: [[{ text: 'Glass frogs hide their blood in the liver.', citations: [articleId] }]],
          summary: 'x',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await run('add_question', {
          pageId,
          askedOn: '2026-11-10',
          question: 'How do they turn clear?',
          answered: false,
        })
      ).status,
    ).toBe(403);
    expect((await run('set_related', { pageId, related: [] })).status).toBe(403);
    expect((await run('cite', { pageId, kind: 'library', path: 'Invented Magazine/a1.html', n: 1 })).status).toBe(403);
    expect((await run('cite', { pageId, kind: 'unsourced', note: 'x' })).status).toBe(403);
    expect(
      (await run('cite', { pageId, kind: 'conversation', sessionId: 'sess-book', turns: [{ dir: 'in', seq: 1 }] }))
        .status,
    ).toBe(403);
    const other = await call('create_page', { title: '树蛙', basis: agreed });
    expect(
      (
        await run('cite', {
          pageId: other.body.pageId,
          kind: 'conversation',
          sessionId: 'sess-read',
          turns: [{ dir: 'in', seq: 5 }],
        })
      ).status,
    ).toBe(403);
    expect(counts()).toEqual({
      ...(before as object),
      pages: (before as any).pages + 1,
      changes: (before as any).changes + 1,
    });

    const turns = await run('cite', {
      pageId,
      kind: 'conversation',
      sessionId: 'sess-read',
      turns: [
        { dir: 'in', seq: 5 },
        { dir: 'out', seq: 7 },
      ],
    });
    expect(turns.status).toBe(200);
    const cited = await run('cite_question', { questionId, citations: [turns.body.citationId], question: 'changed?' });
    expect(cited.status).toBe(200);
    expect(cited.body).toMatchObject({ added: [turns.body.citationId], citations: [articleId, turns.body.citationId] });
    expect(db.prepare('SELECT question, answered, answer, citation_ids FROM questions').all()).toEqual([
      {
        question: 'How do they turn clear?',
        answered: 1,
        answer: 'Red cells go to the liver.',
        citation_ids: JSON.stringify([articleId, turns.body.citationId]),
      },
    ]);

    const view = await board(`/api/runtime-board/wiki/pages/${pageId}`);
    expect(view.body.sidebar.mentions).toMatchObject([
      {
        at: '2026-11-10T09:00:00.000Z',
        channels: ['Invented Reading'],
        summaries: ['How do they turn clear?'],
        conversation: { sessionId: 'sess-read', messageId: 'in-sess-read-5' },
      },
    ]);
  });

  it('refuses cite_question from a chat, a first backfill run and a forged task id', async () => {
    const { questionId, basis } = await supplementOfOldPage();
    expect((await call('cite_question', { questionId, citations: ['cit_x'], basis: agreed })).status).toBe(403);
    expect(
      (
        await call(
          'cite_question',
          { questionId, citations: ['cit_x'], basis: { kind: 'backfill', taskId: 'wiki-backfill-forged' } },
          'soul_agent',
          'token-run',
        )
      ).status,
    ).toBe(403);
    expect((await call('cite_question', { questionId, citations: ['cit_x'], basis })).status).toBe(403);
    db.prepare(`UPDATE backfill_segments SET run_kind = 'backfill'`).run();
    expect(
      (await call('cite_question', { questionId, citations: ['cit_x'], basis }, 'soul_agent', 'token-run')).status,
    ).toBe(403);
  });
});

describe('who gets the wiki service', () => {
  it('serves only the wiki groups, and refuses the next call once the setting is emptied', async () => {
    expect((await call('list_pages', {}, 'qa_reading')).status).toBe(403);
    expect((await call('list_pages', {})).status).toBe(200);
    wikiSetting = '';
    expect((await call('create_page', { title: 'x', basis: agreed })).status).toBe(403);
  });

  it('serves a reading group created later by prefix, never an excluded one, and stops once set back', async () => {
    wikiSetting = 'soul_agent,qa_book_*,qa_generic_*,-qa_generic_weather_alert,-qa_generic_music';
    expect((await call('list_pages', {}, 'qa_book_new_title')).status).toBe(200);
    expect((await call('list_pages', {}, 'qa_generic_history')).status).toBe(200);
    expect((await call('list_pages', {}, 'qa_generic_weather_alert')).status).toBe(403);
    expect((await call('list_pages', {}, 'qa_generic_music')).status).toBe(403);
    expect((await call('list_pages', {}, 'qa_reading')).status).toBe(403);
    wikiSetting = 'soul_agent';
    expect((await call('list_pages', {}, 'qa_book_new_title')).status).toBe(403);
    expect((await call('list_pages', {})).status).toBe(200);
  });

  it('gives no address or bearer scope to a group outside the setting', () => {
    const service: ContainerService = {
      name: 'wiki',
      pathPrefix: '/wiki',
      urlEnv: 'NANOCLAW_HOST_WIKI_URL',
      agentGroupIds: () => [...parseWikiGroups(wikiSetting).ids],
      matchesAgentGroup: (agentGroupId) => parseWikiGroups(wikiSetting).has(agentGroupId),
      createHandler: () => () => undefined,
    };
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(true);
    expect(containerServiceServesGroup(service, 'qa_reading')).toBe(false);
    const scoped = scopeContainerServiceBearer(
      service,
      () => ({ agentGroupId: 'soul_agent', sessionId: 's' }),
      () => false,
    );
    expect(scoped('t')).not.toBeNull();
    wikiSetting = '';
    expect(containerServiceServesGroup(service, 'soul_agent')).toBe(false);
    expect(scoped('t')).toBeNull();
  });
});

describe('panel reads', () => {
  it('opens the full conversation only while the session is stored', async () => {
    const { pageId } = await pageWithCitation();
    const cited = await call('cite', {
      pageId,
      kind: 'conversation',
      sessionId: 'sess-read',
      turns: [{ dir: 'out', seq: 7 }],
      basis: agreed,
    });
    const url = `/api/runtime-board/wiki/citations/${cited.body.citationId}`;
    expect((await board(url)).body.fullConversation).toEqual({ sessionId: 'sess-read', messageId: 'in-sess-read-5' });
    fs.rmSync(sessionFolder('qa_reading', 'sess-read'), { recursive: true });
    const after = await board(url);
    expect(after.body.fullConversation).toBeNull();
    expect(after.body.turns).toHaveLength(1);
  });

  it('serves only listed library documents as plain paragraphs', async () => {
    const { citationId } = await pageWithCitation();
    const detail = await board(`/api/runtime-board/wiki/citations/${citationId}`);
    const doc = await board(`/api/runtime-board/wiki/library/doc/${detail.body.docId}`);
    expect(doc.body.paragraphs).toEqual(['Glass frogs hide their blood in the liver.', 'They sleep by day.']);
    expect(JSON.stringify(doc.body)).not.toContain('<p>');
    expect(doc.body.uses).toHaveLength(0);
    expect((await board('/api/runtime-board/wiki/library/doc/..%2F..%2Fetc')).status).toBe(404);
    expect((await board('/api/runtime-board/wiki/library/doc/0123456789abcdef01234567')).status).toBe(404);
    const next = await board(`/api/runtime-board/wiki/library/paragraph?doc=${detail.body.docId}&n=1`);
    expect(next.body).toMatchObject({ n: 1, total: 2, text: 'They sleep by day.' });
  });
});
