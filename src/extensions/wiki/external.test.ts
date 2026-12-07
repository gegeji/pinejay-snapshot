import Database from 'better-sqlite3';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../core/session/session-manager.js', async () => {
  const nodePath = await import('node:path');
  return { sessionDir: (group: string, session: string) => nodePath.join(fixture.root, 'sessions', group, session) };
});
vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: (id: string) => ({ id, name: id }) }));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: () => undefined, getAllSessions: () => [] }));

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import { createWikiBoardRoute, isLodyIngestRoute } from './board-route.js';
import { citationDetail } from './citations.js';
import { createWikiServiceHandler } from './container-service.js';
import { openWikiDb, WIKI_MIGRATIONS } from './db.js';
import { createExternal, issueToken, revokeToken, verifyToken, type External } from './external.js';
import { Library } from './library.js';
import { pageMentions } from './network.js';
import { addQuestion, createPage, readPage, writeSection, type WriteBasis } from './store.js';
import { createMemoryWriteback, WRITEBACK_QUIET_MS } from './writeback.js';

const NOW = new Date('2026-11-20T09:00:00.000Z');
const API = '/api/runtime-board/wiki/';

let db: Database.Database;
let library: Library;
let audits: Record<string, unknown>[];
let started: { group: string; prompt: string; id: string }[];
let taskStatus: string;
let soulInWiki: boolean;
let external: External;
let secret: string;

function ingestBody(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'lody-req-0001',
    source: 'lody',
    sessionId: 'invented-session-1',
    workspaceId: 'invented-ws',
    sessionTitle: 'Invented paper reading',
    topic: 'How the three invented systems overlap compute and I/O',
    request: { turnId: 't-req' },
    turns: [
      {
        id: 't-1',
        index: 6,
        role: 'user',
        author: 'You',
        text: 'Compare the three papers?',
        at: '2026-11-20T08:00:00Z',
      },
      {
        id: 't-2',
        index: 7,
        role: 'assistant',
        author: 'Claude',
        text: 'All three keep the graph on SSD and only PQ codes in GPU memory.',
        at: '2026-11-20T08:00:30Z',
      },
      {
        id: 't-req',
        index: 16,
        role: 'user',
        author: 'You',
        text: 'Record this in the wiki.',
        at: '2026-11-20T08:40:00Z',
      },
    ],
    ...overrides,
  };
}

async function board(
  method: string,
  pathname: string,
  body?: unknown,
  context: Partial<BoardRouteContext> = {},
  authorization: string | undefined = `Bearer ${secret}`,
) {
  const route = createWikiBoardRoute({ db: () => db, library: () => library, now: () => NOW });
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
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    url: pathname,
    method,
    headers: authorization ? { authorization } : {},
  }) as unknown as http.IncomingMessage;
  await route.handle(method, pathname, req, res, {
    actorId: 'local-operator',
    listener: 'local',
    loopbackToken: null,
    websiteSession: null,
    recordAudit: (input) => audits.push(input as unknown as Record<string, unknown>),
    ...context,
  });
  return { status, body: JSON.parse(text) as Record<string, any> };
}

const service = () =>
  createWikiServiceHandler({
    resolveBearerIdentity: (bearer) =>
      bearer === 'token-run'
        ? { agentGroupId: 'soul_agent', sessionId: 'sess-run' }
        : bearer === 'token-chat'
          ? { agentGroupId: 'soul_agent', sessionId: 'sess-chat' }
          : null,
    db: () => db,
    library: () => library,
    isWikiGroup: (group) => group === 'soul_agent',
    now: () => NOW,
    external,
    models: {
      async structuredTurn(_group, request) {
        const indexes = [...request.prompt.matchAll(/<item index="(\d+)">/g)].map((match) => Number(match[1]));
        return { sentences: indexes.map((index) => ({ index, supported: true, missing: '' })) };
      },
    },
  });

async function call(op: string, body: Record<string, unknown>, bearer = 'token-run') {
  const handler = service();
  return new Promise<{ status: number; body: Record<string, any> }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk: string) => resolve({ status, body: JSON.parse(chunk) as Record<string, any> }),
    } as unknown as http.ServerResponse;
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url: `/wiki/${op}`,
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}` },
    }) as unknown as http.IncomingMessage;
    handler(req, res);
  });
}

async function runningIngest() {
  const handed = await board('POST', `${API}external/ingest`, ingestBody());
  expect(handed.status).toBe(202);
  external.tick(NOW);
  const row = db.prepare('SELECT * FROM external_ingests WHERE id = ?').get(handed.body.ingestId) as {
    task_id: string;
    status: string;
  };
  expect(row.status).toBe('running');
  return { ingestId: handed.body.ingestId as string, basis: { kind: 'external', taskId: row.task_id } };
}

beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-external-'));
  db = openWikiDb(':memory:');
  library = new Library(db, () => path.join(fixture.root, 'kb', 'epub'));
  audits = [];
  started = [];
  taskStatus = 'processing';
  soulInWiki = true;
  external = createExternal({
    db: () => db,
    isWikiGroup: (group) => soulInWiki && group === 'soul_agent',
    agent: {
      runTask: (group, request) => {
        started.push({ group, prompt: request.prompt, id: request.id });
        return { sessionId: 'sess-run', taskId: request.id, created: true };
      },
      stopTask: () => undefined,
    },
    query: {
      listTasks: (_group: string, _session: string, filter?: { seriesOrId?: string }) => [
        { id: String(filter?.seriesOrId), seriesId: null, status: taskStatus, recurrence: null, content: '{}' },
      ],
    } as never,
  });
  secret = issueToken(db, { label: 'Lody', actor: 'operator' }, NOW).secret;
});

afterEach(() => {
  db.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('the Lody token', () => {
  it('is the only machine credential: issuing a new one revokes the old, and revoked or wrong secrets fail', () => {
    expect(verifyToken(db, secret, NOW)?.caller).toBe('lody');
    const second = issueToken(db, { label: 'again', actor: 'operator' }, NOW);
    expect(second.revoked).toHaveLength(1);
    expect(verifyToken(db, secret, NOW)).toBeNull();
    expect(verifyToken(db, second.secret, NOW)?.id).toBe(second.token.id);
    revokeToken(db, second.token.id, 'operator', NOW);
    expect(verifyToken(db, second.secret, NOW)).toBeNull();
    expect(verifyToken(db, null, NOW)).toBeNull();
    expect(verifyToken(db, 'pjw_not-a-token', NOW)).toBeNull();
    const stored = db.prepare('SELECT secret_hash FROM ingest_tokens').all() as { secret_hash: string }[];
    expect(stored.every((row) => !row.secret_hash.includes(second.secret))).toBe(true);
  });
});

describe('the ingest route', () => {
  it('refuses a request without the token, with a wrong one or a revoked one, and stores nothing', async () => {
    expect((await board('POST', `${API}external/ingest`, ingestBody(), {}, '')).status).toBe(401);
    expect((await board('POST', `${API}external/ingest`, ingestBody(), {}, 'Bearer pjw_wrong')).status).toBe(401);
    const old = secret;
    secret = issueToken(db, { label: 'new', actor: 'operator' }, NOW).secret;
    expect((await board('POST', `${API}external/ingest`, ingestBody(), {}, `Bearer ${old}`)).status).toBe(401);
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_snapshots').get()).toEqual({ n: 0 });
  });

  it('serves only the local listener, and the public listener refuses it before any session check', async () => {
    expect(isLodyIngestRoute('POST', `${API}external/ingest`)).toBe(true);
    expect(isLodyIngestRoute('GET', `${API}external/ingests/xi_1`)).toBe(true);
    expect(isLodyIngestRoute('GET', `${API}external/snapshots/xs_1`)).toBe(false);
    const publicCall = await board('POST', `${API}external/ingest`, ingestBody(), {
      listener: 'public',
      websiteSession: { username: 'owner', provider: 'passkey', humanSession: true },
    });
    expect(publicCall.status).toBe(404);
  });

  it('stores a snapshot and queues an ingest; a repeated request id answers the same ingest', async () => {
    const first = await board('POST', `${API}external/ingest`, ingestBody());
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: 'queued', topic: expect.stringContaining('overlap') });
    const again = await board('POST', `${API}external/ingest`, ingestBody());
    expect(again.status).toBe(200);
    expect(again.body.ingestId).toBe(first.body.ingestId);
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_snapshots').get()).toEqual({ n: 1 });
    const second = await board('POST', `${API}external/ingest`, ingestBody({ requestId: 'lody-req-0002' }));
    const versions = db.prepare('SELECT version FROM external_snapshots ORDER BY version').all();
    expect(versions).toEqual([{ version: 1 }, { version: 2 }]);
    expect(second.body.snapshotId).not.toBe(first.body.snapshotId);
    const status = await board('GET', `${API}external/ingests/${first.body.ingestId}`);
    expect(status.status).toBe(200);
    expect(status.body.ingestId).toBe(first.body.ingestId);
    expect(audits.filter((entry) => entry.action === 'wiki_external_ingest')).toHaveLength(3);
  });

  it('rejects a hand-in whose request is not one of its user turns, or that is too long', async () => {
    const wrongRequest = await board('POST', `${API}external/ingest`, ingestBody({ request: { turnId: 't-2' } }));
    expect(wrongRequest.status).toBe(400);
    const turns = Array.from({ length: 41 }, (_, index) => ({
      id: `t${index}`,
      role: 'user',
      author: 'You',
      text: 'x',
      at: '2026-11-20T08:00:00Z',
    }));
    const tooMany = await board('POST', `${API}external/ingest`, ingestBody({ turns, request: { turnId: 't0' } }));
    expect(tooMany.status).toBe(400);
    expect(db.prepare('SELECT COUNT(*) AS n FROM external_ingests').get()).toEqual({ n: 0 });
  });
});

function chatBasis(): WriteBasis {
  return {
    kind: 'agreed',
    agentGroupId: 'soul_agent',
    sessionId: 'sess-chat',
    messageId: 'in-1',
    text: 'ok',
    at: NOW.toISOString(),
  };
}

describe('the snapshot', () => {
  it('rejects a second snapshot identity for the same source, session and version', async () => {
    const handed = await board('POST', `${API}external/ingest`, ingestBody());
    const id = handed.body.snapshotId as string;
    db.pragma('foreign_keys = OFF');
    db.pragma('recursive_triggers = OFF');
    const snapshots = db.prepare('SELECT * FROM external_snapshots ORDER BY id');
    const turns = db.prepare('SELECT * FROM external_turns ORDER BY snapshot_id, position');
    const originalSnapshots = snapshots.all();
    const originalTurns = turns.all();
    expect(originalSnapshots).toHaveLength(1);
    expect(originalTurns.length).toBeGreaterThan(0);
    expect(() =>
      db
        .prepare(
          `INSERT OR REPLACE INTO external_snapshots (id, source, session_id, version, session_title, link,
           request_turn_id, request_text, request_at, submitted_at)
         SELECT ?, source, session_id, version, session_title, link,
           request_turn_id, request_text, request_at, submitted_at FROM external_snapshots WHERE id = ?`,
        )
        .run('other-snapshot', id),
    ).toThrow(/immutable/);
    expect(snapshots.all()).toEqual(originalSnapshots);
    expect(turns.all()).toEqual(originalTurns);
  });

  it('cannot be changed or deleted once written', async () => {
    const handed = await board('POST', `${API}external/ingest`, ingestBody());
    const id = handed.body.snapshotId as string;
    expect(() => db.prepare(`UPDATE external_turns SET text = 'changed' WHERE snapshot_id = ?`).run(id)).toThrow(
      /immutable/,
    );
    expect(() => db.prepare('DELETE FROM external_turns WHERE snapshot_id = ?').run(id)).toThrow(/immutable/);
    expect(() => db.prepare(`UPDATE external_snapshots SET session_title = 'x' WHERE id = ?`).run(id)).toThrow(
      /immutable/,
    );
    expect(() => db.prepare('DELETE FROM external_snapshots WHERE id = ?').run(id)).toThrow(/immutable/);
    expect(() =>
      db
        .prepare(
          `INSERT OR REPLACE INTO external_turns (snapshot_id, position, turn_id, role, author, text, at)
           VALUES (?, 0, 't-1', 'user', 'You', 'replaced', '2026-11-20T08:00:00Z')`,
        )
        .run(id),
    ).toThrow(/immutable/);
  });
});

describe('the ingest task', () => {
  it('waits while Soul is outside the wiki switch, then runs one task at a time with the turns as material', async () => {
    soulInWiki = false;
    await board('POST', `${API}external/ingest`, ingestBody());
    await board('POST', `${API}external/ingest`, ingestBody({ requestId: 'lody-req-0002' }));
    external.tick(NOW);
    expect(started).toHaveLength(0);
    soulInWiki = true;
    external.tick(NOW);
    external.tick(NOW);
    expect(started).toHaveLength(1);
    expect(started[0]!.group).toBe('soul_agent');
    expect(started[0]!.prompt).toContain('All three keep the graph on SSD');
    expect(started[0]!.prompt).toContain('citations array of wiki_add_question');
    expect(started[0]!.prompt).toContain('wiki_cite_question is only available in backfill supplement tasks');
    expect(started[0]!.prompt).toContain(`"taskId": "${started[0]!.id}"`);
    taskStatus = 'completed';
    external.tick(NOW);
    expect(started).toHaveLength(2);
    const statuses = db.prepare('SELECT status FROM external_ingests ORDER BY queued_at, id').all();
    expect(statuses).toEqual([{ status: 'done' }, { status: 'running' }]);
  });

  it('writes pages from its own snapshot only, under the ordinary checks', async () => {
    const { basis } = await runningIngest();
    const page = await call('create_page', { title: 'GPU graph search', basis });
    expect(page.status).toBe(200);
    const cited = await call('cite', { pageId: page.body.pageId, kind: 'external', positions: [1], basis });
    expect(cited.status).toBe(200);
    const library = await call('cite', { pageId: page.body.pageId, kind: 'library', path: 'a.html', n: 0, basis });
    expect(library.status).toBe(403);
    const outside = await call('cite', { pageId: page.body.pageId, kind: 'external', positions: [7], basis });
    expect(outside.status).toBe(404);
    const written = await call('write_section', {
      pageId: page.body.pageId,
      baseVersion: page.body.version,
      heading: null,
      paragraphs: [
        [{ text: 'The graph stays on SSD and GPU memory holds only PQ codes.', citations: [cited.body.citationId] }],
      ],
      summary: 'Lead',
      basis,
    });
    expect(written.status).toBe(200);
    const question = await call('add_question', {
      pageId: page.body.pageId,
      askedOn: '2026-11-20',
      question: 'How do the three differ?',
      answered: true,
      answer: 'By where they overlap compute and I/O.',
      citations: [cited.body.citationId],
      basis,
    });
    expect(question.status).toBe(200);
    expect((await call('cite_question', { questionId: question.body.questionId, citations: [], basis })).status).toBe(
      403,
    );
    expect((await call('finish_job', { reason: 'x', basis })).status).toBe(403);
    expect((await call('create_page', { title: 'Other', basis }, 'token-chat')).status).toBe(403);

    const detail = citationDetail(db, library as never, cited.body.citationId);
    expect(detail).toMatchObject({
      kind: 'external',
      channel: 'Lody',
      sessionTitle: 'Invented paper reading',
      link: 'lody://session/invented-session-1?workspace=invented-ws',
      turns: [{ role: 'assistant', author: 'Claude' }],
    });
    const mentions = pageMentions(db, page.body.pageId, { topic: (id) => id, stored: () => false });
    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ channels: ['Lody'], conversation: null });
    expect(mentions[0]!.snapshot?.snapshotId).toBe((detail as { snapshotId: string }).snapshotId);
  });

  it('refuses an external citation to anything but an ingest task', async () => {
    const page = createPage(db, { title: 'Chat page', basis: chatBasis() }, NOW);
    const refused = await call(
      'cite',
      { pageId: page.pageId, kind: 'external', positions: [0], basis: { kind: 'agreed', messageId: 1 } },
      'token-chat',
    );
    expect(refused.status).toBe(403);
  });
});

describe('undoing an ingest', () => {
  it('keeps a created page that still has a question from another discussion', async () => {
    const { ingestId, basis } = await runningIngest();
    const {
      body: { pageId },
    } = await call('create_page', { title: 'Shared topic', basis });
    const question = { pageId, askedOn: '2026-11-20', answered: false };
    await call('add_question', { ...question, question: 'Imported question?', basis });
    taskStatus = 'completed';
    external.tick(NOW);
    addQuestion(db, { ...question, question: 'Later question?', basis: chatBasis() }, NOW);

    const result = external.revert(ingestId, 'operator', NOW);
    expect(result.pagesDeleted).toEqual([]);
    expect(result.questionsRemoved).toBe(1);
    expect(readPage(db, pageId)?.questions.map((entry) => entry.question)).toEqual(['Later question?']);
  });

  it('writes an existing page back to memory after undoing only its imported questions', async () => {
    const { pageId } = createPage(db, { title: 'Existing topic', basis: chatBasis() }, NOW);
    const { ingestId, basis } = await runningIngest();
    await call('add_question', {
      pageId,
      askedOn: '2026-11-20',
      answered: false,
      question: 'Imported question?',
      basis,
    });
    taskStatus = 'completed';
    external.tick(NOW);
    const upsert = vi.fn(async (_input: { content: string }) => {});
    const writeback = createMemoryWriteback({
      db: () => db,
      settings: () => ({ on: true }),
      cli: { available: () => true, show: async () => null, upsert, remove: async () => {} },
      recordEvent: () => {},
    });
    await writeback.tick(new Date(NOW.getTime() + WRITEBACK_QUIET_MS));
    expect(upsert.mock.calls[0]?.[0].content).toContain('Imported question?');
    const before = readPage(db, pageId)!;
    const undoneAt = new Date(NOW.getTime() + WRITEBACK_QUIET_MS + 1000);
    external.revert(ingestId, 'operator', undoneAt);
    expect(readPage(db, pageId)).toMatchObject({ version: before.version + 1, updatedAt: undoneAt.toISOString() });
    await writeback.tick(new Date(undoneAt.getTime() + WRITEBACK_QUIET_MS));
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1]![0].content).not.toContain('Imported question?');
  });

  it('deletes the pages it created, restores the sections it changed and removes its questions', async () => {
    const existing = createPage(db, { title: 'Existing topic', basis: chatBasis() }, NOW);
    const before = writeSection(
      db,
      {
        pageId: existing.pageId,
        baseVersion: 1,
        heading: 'Before',
        paragraphs: [[{ text: 'Old text.', citations: [unsourced(existing.pageId)] }]],
        summary: 'old',
        basis: chatBasis(),
      },
      NOW,
    );
    const { ingestId, basis } = await runningIngest();
    const created = await call('create_page', { title: 'New topic', basis });
    const cite = await call('cite', { pageId: existing.pageId, kind: 'external', positions: [1], basis });
    const current = readPage(db, existing.pageId)!;
    const section = current.sections.find((entry) => entry.id === before.sectionId)!;
    const rewrite = await call('write_section', {
      pageId: existing.pageId,
      sectionId: section.id,
      baseVersion: section.version,
      heading: 'Before',
      paragraphs: [[{ text: 'GPU memory holds only PQ codes.', citations: [cite.body.citationId] }]],
      summary: 'from Lody',
      basis,
    });
    expect(rewrite.status).toBe(200);
    await call('add_question', {
      pageId: existing.pageId,
      askedOn: '2026-11-20',
      question: 'Q?',
      answered: false,
      basis,
    });
    taskStatus = 'completed';
    external.tick(NOW);
    const result = external.revert(ingestId, 'operator', NOW);
    expect(result.pagesDeleted).toEqual([created.body.pageId]);
    expect(result.sectionsReverted).toEqual([section.id]);
    expect(result.questionsRemoved).toBe(1);
    expect(readPage(db, created.body.pageId)).toBeNull();
    const restored = readPage(db, existing.pageId)!;
    expect(JSON.stringify(restored.sections)).toContain('Old text.');
    expect(restored.questions).toHaveLength(0);
    expect(() => external.revert(ingestId, 'operator', NOW)).toThrow(/reverted/);
  });
});

function unsourced(pageId: string): string {
  const id = `cit_unsourced_${pageId}`;
  db.prepare(
    `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
     VALUES (?, ?, 99, 'unsourced', 'note', '{}', 'note', 'test', ?)`,
  ).run(id, pageId, NOW.toISOString());
  return id;
}

describe('the database upgrade', () => {
  it('keeps every citation when the citation table is rebuilt for the new kind', () => {
    const file = path.join(fixture.root, 'old.db');
    const old = new Database(file);
    old.pragma('foreign_keys = ON');
    for (const migration of WIKI_MIGRATIONS.slice(0, 6)) old.exec(migration);
    old.pragma('user_version = 6');
    old
      .prepare(
        `INSERT INTO pages (id, title, origin, created_at, updated_at) VALUES ('pg_old', 'Old', 'agreed', 'x', 'x')`,
      )
      .run();
    old
      .prepare(
        `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, status, created_by, created_at)
       VALUES ('cit_old', 'pg_old', 1, 'library', 'Book', '{"path":"a"}', 'quoted', 'changed', 'soul', 'x')`,
      )
      .run();
    expect(() =>
      old
        .prepare(
          `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
           VALUES ('cit_early', 'pg_old', 3, 'external', 't', '{}', '[]', 'soul', 'x')`,
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(old.prepare("SELECT name FROM sqlite_master WHERE name = 'external_snapshots'").get()).toBeUndefined();
    old.close();
    const upgraded = openWikiDb(file);
    expect(upgraded.pragma('user_version', { simple: true })).toBe(WIKI_MIGRATIONS.length);
    expect(upgraded.prepare('SELECT * FROM citations').all()).toEqual([
      {
        id: 'cit_old',
        page_id: 'pg_old',
        number: 1,
        kind: 'library',
        title: 'Book',
        locator: '{"path":"a"}',
        quoted: 'quoted',
        status: 'changed',
        created_by: 'soul',
        created_at: 'x',
      },
    ]);
    expect(() =>
      upgraded
        .prepare(
          `INSERT INTO citations (id, page_id, number, kind, title, locator, quoted, created_by, created_at)
           VALUES ('cit_new', 'pg_old', 2, 'external', 't', '{}', '[]', 'soul', 'x')`,
        )
        .run(),
    ).not.toThrow();
    upgraded.close();
  });
});

describe('the Lody settings routes', () => {
  const person: Partial<BoardRouteContext> = {
    listener: 'public',
    websiteSession: { username: 'owner', provider: 'passkey', humanSession: true },
  };

  it('issues a token only for a person or the local operator, answers the secret once and keeps only its hash', async () => {
    const machine = await board(
      'POST',
      `${API}external/tokens`,
      {},
      {
        listener: 'public',
        websiteSession: { username: 'robot', provider: 'token', humanSession: false },
      },
    );
    expect(machine.status).toBe(403);
    const issued = await board('POST', `${API}external/tokens`, {}, person);
    expect(issued.status).toBe(200);
    expect(issued.body.secret).toMatch(/^pjw_/);
    const listed = await board('GET', `${API}external/tokens`, undefined, person);
    expect(JSON.stringify(listed.body)).not.toContain(issued.body.secret);
    expect(listed.body.tokens.filter((token: { revokedAt: string | null }) => !token.revokedAt)).toHaveLength(1);
    expect(verifyToken(db, secret, NOW)).toBeNull();
    const revoked = await board('POST', `${API}external/tokens/${issued.body.token.id}/revoke`, {}, person);
    expect(revoked.status).toBe(200);
    expect(verifyToken(db, issued.body.secret, NOW)).toBeNull();
    expect(audits.map((entry) => entry.action)).toEqual(['wiki_lody_token_issue', 'wiki_lody_token_revoke']);
  });

  it('lists hand-ins with the request and undoes only a finished one', async () => {
    const { ingestId, basis } = await runningIngest();
    await call('create_page', { title: 'Undo me', basis });
    const listed = await board('GET', `${API}external/ingests`, undefined, person);
    expect(listed.body.ingests[0]).toMatchObject({
      ingestId,
      status: 'running',
      sessionTitle: 'Invented paper reading',
      request: 'Record this in the wiki.',
    });
    expect((await board('POST', `${API}external/ingests/${ingestId}/undo`, {}, person)).status).toBe(400);
    taskStatus = 'completed';
    external.tick(NOW);
    expect(
      (await board('POST', `${API}external/ingests/${ingestId}/undo`, {}, { listener: 'public', websiteSession: null }))
        .status,
    ).toBe(403);
    const undone = await board('POST', `${API}external/ingests/${ingestId}/undo`, {}, person);
    expect(undone.status).toBe(200);
    expect(undone.body.pagesDeleted).toHaveLength(1);
  });
});
