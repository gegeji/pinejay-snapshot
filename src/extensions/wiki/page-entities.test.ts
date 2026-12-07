import Database from 'better-sqlite3';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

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
  ];
  return { getSession: (id: string) => sessions.find((s) => s.id === id), getAllSessions: () => sessions };
});

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import { createWikiBoardRoute } from './board-route.js';
import { wikiChronicleHandoffs, type HandoffMode } from './chronicle-handoffs.js';
import { createWikiServiceHandler } from './container-service.js';
import { openWikiDb } from './db.js';
import { Library } from './library.js';
import { pageEntitiesView, type EntityLookup, type LinkedEntity } from './page-entities.js';
import { createPage } from './store.js';
import { PAGE_ENTITIES_HEADING, renderPageMarkdown } from './writeback.js';

const NOW = new Date('2026-11-22T12:00:00.000Z');
const OWNER = 'telegram:owner';

let db: Database.Database;
let chronicleOn: boolean;
let mode: HandoffMode;
let server: http.Server;
let base: string;
let pageId: string;
let audits: Record<string, unknown>[];

const CHRONICLE: Record<number, { type: string; name: string; mergedInto?: number; live?: boolean }> = {
  41: { type: 'person', name: '示例烘焙老师' },
  42: { type: 'person', name: '示例烘焙老师（旧）', mergedInto: 41 },
  43: { type: 'place', name: '示例城' },
  44: { type: 'occurrence', name: '示例烘焙课（2026-08-22）', live: false },
  45: { type: 'occurrence', name: '体检复查（2026-11-10）' },
};

const lookup: EntityLookup = (ids) => {
  const answers = new Map<number, LinkedEntity | null>();
  for (const requested of ids) {
    let id = requested;
    while (CHRONICLE[id]?.mergedInto) id = CHRONICLE[id]!.mergedInto!;
    const entry = CHRONICLE[id];
    answers.set(
      requested,
      entry ? { id, type: entry.type, displayName: entry.name, live: entry.live !== false } : null,
    );
  }
  return answers;
};

async function call(op: string, body: Record<string, unknown>, bearer = 'token-soul') {
  const response = await fetch(`${base}/wiki/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const agreed = { kind: 'agreed', messageId: 1 };

beforeEach(async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-entities-'));
  db = openWikiDb(':memory:');
  chronicleOn = true;
  mode = 'review';
  audits = [];
  const folder = path.join(fixture.root, 'sessions', 'soul_agent', 'sess-soul');
  fs.mkdirSync(folder, { recursive: true });
  ensureSchema(path.join(folder, 'inbound.db'), 'inbound');
  ensureSchema(path.join(folder, 'outbound.db'), 'outbound');
  const store = new Database(path.join(folder, 'inbound.db'));
  store
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, 1, 'chat', ?, 'completed', ?)`,
    )
    .run('in-1', '2026-11-22T11:00:00.000Z', JSON.stringify({ sender: { user_id: OWNER }, text: '好，记吧' }));
  store.close();
  pageId = createPage(
    db,
    {
      title: '天然酵种',
      basis: {
        kind: 'agreed',
        agentGroupId: 'soul_agent',
        sessionId: 'sess-soul',
        messageId: 'in-1',
        text: 'x',
        at: NOW.toISOString(),
      },
    } as never,
    NOW,
  ).pageId;
  const handler = createWikiServiceHandler({
    resolveBearerIdentity: (bearer) =>
      bearer === 'token-soul' ? { agentGroupId: 'soul_agent', sessionId: 'sess-soul' } : null,
    db: () => db,
    library: () => new Library(db, () => path.join(fixture.root, 'kb')),
    isWikiGroup: (group) => group === 'soul_agent',
    isOwner: (userId) => userId === OWNER,
    now: () => NOW,
    hostInbound: () => ({
      senderUserId: OWNER,
      senderIsBot: false,
      receivedAt: '2026-11-22T11:00:00.000Z',
      text: '好，记吧',
    }),
    models: { structuredTurn: async () => ({}) },
    entities: () => (chronicleOn ? lookup : null),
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

describe('registering the people and events a page names', () => {
  it('keeps the merged-into entity, replaces the whole list and shows only what still stands', async () => {
    const first = await call('link_entities', {
      pageId,
      entities: [
        { entityId: 42, note: '建议先按一比一比一喂养，稳定后再调' },
        { entityId: 44, note: '在烘焙课上讨论过' },
      ],
      basis: agreed,
    });
    expect(first).toMatchObject({ status: 200, body: { count: 2 } });
    expect(db.prepare('SELECT entity_id, note FROM page_entities ORDER BY position').all()).toEqual([
      { entity_id: 41, note: '建议先按一比一比一喂养，稳定后再调' },
      { entity_id: 44, note: '在烘焙课上讨论过' },
    ]);
    expect(pageEntitiesView(db, pageId, lookup)).toEqual([
      {
        entityId: 41,
        kind: 'entity',
        type: 'person',
        name: '示例烘焙老师',
        note: '建议先按一比一比一喂养，稳定后再调',
      },
    ]);
    const read = await call('read_page', { pageId });
    expect(read.body.entities).toEqual([
      { entityId: 41, note: '建议先按一比一比一喂养，稳定后再调', name: '示例烘焙老师' },
      { entityId: 44, note: '在烘焙课上讨论过', name: '示例烘焙课（2026-08-22）' },
    ]);
    await call('link_entities', { pageId, entities: [{ entityId: 45, note: '医生建议少吃方便食品' }], basis: agreed });
    expect(pageEntitiesView(db, pageId, lookup).map((entity) => [entity.entityId, entity.kind])).toEqual([
      [45, 'occurrence'],
    ]);
    db.prepare(`UPDATE page_entities SET entity_id = 42`).run();
    expect(pageEntitiesView(db, pageId, lookup)[0]!.entityId).toBe(41);
    expect(pageEntitiesView(db, pageId, null)).toEqual([]);
  });

  it('refuses a place, an unknown id, a missing note, and everything while Chronicle is off', async () => {
    const write = (entities: unknown) => call('link_entities', { pageId, entities, basis: agreed });
    expect((await write([{ entityId: 43, note: '在那里开的会' }])).status).toBe(400);
    expect((await write([{ entityId: 99, note: 'x' }])).status).toBe(404);
    expect((await write([{ entityId: 41, note: ' ' }])).status).toBe(400);
    chronicleOn = false;
    expect((await write([{ entityId: 41, note: '建议先按一比一比一喂养' }])).status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM page_entities').get()).toEqual({ n: 0 });
  });

  it('needs a write basis, and a comment, supplement or chronicle run basis is refused', async () => {
    const entities = [{ entityId: 41, note: '建议先按一比一比一喂养' }];
    expect((await call('link_entities', { pageId, entities })).status).toBe(400);
    for (const basis of [
      { kind: 'suggestion', taskId: 'wiki-suggest-1' },
      { kind: 'chronicle', taskId: 'wiki-chronicle-1' },
      { kind: 'backfill', taskId: 'wiki-backfill-1' },
    ]) {
      expect((await call('link_entities', { pageId, entities, basis })).status).toBe(403);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM page_entities').get()).toEqual({ n: 0 });
  });

  it('writes the names and the links into the page the memory store gets, nothing else', async () => {
    await call('link_entities', {
      pageId,
      entities: [{ entityId: 41, note: '建议先按一比一比一喂养，稳定后再调' }],
      basis: agreed,
    });
    const markdown = renderPageMarkdown(db, pageId, lookup)!.markdown;
    const section = `## ${PAGE_ENTITIES_HEADING}\n\n- 示例烘焙老师：建议先按一比一比一喂养，稳定后再调\n`;
    expect(markdown).toContain(section);
    expect(renderPageMarkdown(db, pageId, null)!.markdown).not.toContain('相关的人和事');
  });
});

describe('the hand-off check list', () => {
  async function board(method: string, pathname: string, body?: unknown, context: Partial<BoardRouteContext> = {}) {
    const route = createWikiBoardRoute({
      db: () => db,
      library: () => new Library(db, () => fixture.root),
      now: () => NOW,
      handoffMode: () => mode,
    });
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
      headers: {},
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
  const API = '/api/runtime-board/wiki/chronicle-handoffs';

  function handoff(key: string, status: string, verified = 1, fragmentId: number | null = null) {
    db.prepare(
      `INSERT INTO chronicle_handoffs (source_key, text, said_at, origin, origin_ref, locator, note, status, source_verified,
         fragment_id, created_by, created_at)
       VALUES (?, ?, ?, 'backfill', 'sess-read:1', ?, '讲到师傅', ?, ?, ?, 'soul_agent', ?)`,
    ).run(
      key,
      `原话 ${key}`,
      NOW.toISOString(),
      JSON.stringify({ agentGroupId: 'qa_reading' }),
      status,
      verified,
      fragmentId,
      NOW.toISOString(),
    );
  }

  it('lists the turns with their source and verification, and nothing while the switch is off', async () => {
    handoff('wiki:s:1:1', 'held');
    handoff('wiki:s:1:2', 'held', 0);
    handoff('wiki:s:1:3', 'written', 1, 4182);
    const listed = await board('GET', API);
    expect(listed.body).toMatchObject({ mode: 'review', held: 2 });
    expect(
      listed.body.rows.map((row: any) => [
        row.sourceKey,
        row.status,
        row.sourceVerified,
        row.fragmentId,
        row.sourceLabel,
      ]),
    ).toEqual([
      ['wiki:s:1:1', 'held', true, null, 'qa_reading'],
      ['wiki:s:1:2', 'held', false, null, 'qa_reading'],
      ['wiki:s:1:3', 'written', true, 4182, 'qa_reading'],
    ]);
    mode = 'off';
    expect((await board('GET', API)).body).toEqual({ mode: 'off', held: 0, rows: [] });
    expect((await board('POST', `${API}/release-all`, { requestId: 'op-release-0001' })).status).toBe(403);
  });

  it('releases all only verified turns, releases an unverified one when named, and repeats nothing for the same operation', async () => {
    handoff('wiki:s:1:1', 'held');
    handoff('wiki:s:1:2', 'held', 0);
    const all = await board('POST', `${API}/release-all`, { requestId: 'op-release-0001' });
    expect(all).toMatchObject({ status: 200, body: { released: ['wiki:s:1:1'] } });
    expect((await board('POST', `${API}/release-all`, { requestId: 'op-release-0001' })).body).toEqual({
      released: ['wiki:s:1:1'],
    });
    db.prepare('UPDATE panel_writes SET result = ? WHERE request_id = ?').run(
      JSON.stringify({ dropped: [] }),
      'op-release-0001',
    );
    expect((await board('POST', `${API}/release-all`, { requestId: 'op-release-0001' })).body.error).toBe(
      'request-reused',
    );
    expect(db.prepare(`SELECT source_key, status FROM chronicle_handoffs ORDER BY source_key`).all()).toEqual([
      { source_key: 'wiki:s:1:1', status: 'released' },
      { source_key: 'wiki:s:1:2', status: 'held' },
    ]);
    expect((await board('POST', `${API}/release`, { requestId: 'op-release-0002', keys: ['wiki:s:1:2'] })).status).toBe(
      200,
    );
    expect(
      wikiChronicleHandoffs(
        () => db,
        () => mode,
      )
        .released(10)
        .map((turn) => turn.sourceKey),
    ).toEqual(['wiki:s:1:1', 'wiki:s:1:2']);
    expect(audits.filter((audit) => audit.status === 'succeeded').map((audit) => audit.action)).toEqual([
      'wiki_handoff_release_all',
      'wiki_handoff_release_all',
      'wiki_handoff_release',
    ]);
  });

  it('drops and revokes, and sends a revoked written turn to Chronicle for withdrawal', async () => {
    handoff('wiki:s:1:1', 'held');
    handoff('wiki:s:1:3', 'written', 1, 4182);
    expect((await board('POST', `${API}/drop-all`, { requestId: 'op-drop-00001' })).body).toEqual({
      dropped: ['wiki:s:1:1'],
    });
    expect((await board('POST', `${API}/revoke`, { requestId: 'op-revoke-0001', keys: ['wiki:s:1:1'] })).status).toBe(
      400,
    );
    expect((await board('POST', `${API}/revoke`, { requestId: 'op-revoke-0002', keys: ['wiki:s:1:3'] })).status).toBe(
      200,
    );
    expect(
      wikiChronicleHandoffs(
        () => db,
        () => mode,
      ).pendingRetractions(10),
    ).toEqual([{ sourceKey: 'wiki:s:1:3', fragmentId: 4182 }]);
  });

  it('takes a person, never a Bearer caller or a public request without a website sign-in, and an operation id', async () => {
    handoff('wiki:s:1:1', 'held');
    expect(
      (await board('POST', `${API}/release-all`, { requestId: 'op-release-0001' }, { bearer: true })).body,
    ).toEqual({
      error: 'bearer_not_allowed',
    });
    expect(
      (
        await board(
          'POST',
          `${API}/release-all`,
          { requestId: 'op-release-0001' },
          { listener: 'public', websiteSession: null },
        )
      ).body,
    ).toEqual({ error: 'website_login_required' });
    expect((await board('POST', `${API}/release-all`, {})).status).toBe(400);
    expect(db.prepare(`SELECT status FROM chronicle_handoffs`).get()).toEqual({ status: 'held' });
  });
});
