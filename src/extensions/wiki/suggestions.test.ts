import type Database from 'better-sqlite3';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../core/session/session-manager.js', async () => {
  const nodePath = await import('node:path');
  return { sessionDir: (group: string, session: string) => nodePath.join(fixture.root, 'sessions', group, session) };
});
vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => ({ id, name: id }),
}));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: () => undefined, getAllSessions: () => [] }));

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import type { TaskRow } from '../../shared/contracts/host-capabilities.js';
import { createWikiBoardRoute } from './board-route.js';
import { citeLibrary, citeUnsourced } from './citations.js';
import { createWikiServiceHandler } from './container-service.js';
import { openWikiDb } from './db.js';
import { Library } from './library.js';
import { createPage, readPage, writeSection, type WriteBasis } from './store.js';
import { createSuggestions, SUGGESTION_DEADLINE_MS, type Suggestions } from './suggestions.js';

const NOW = new Date('2026-11-19T12:00:00.000Z');
const AGREED: WriteBasis = {
  kind: 'agreed',
  agentGroupId: 'soul_agent',
  sessionId: 'sess-soul',
  messageId: 'in-1',
  text: '好，记吧',
  at: '2026-11-19T11:00:00.000Z',
};

let db: Database.Database;
let library: Library;
let suggestionsOn: boolean;
let suggestions: Suggestions;
let now: Date;
let tasks: Map<string, TaskRow & { sessionId: string }>;
let inserted: { agentGroupId: string; request: Record<string, any> }[];
let stopped: string[];
let audits: Record<string, unknown>[];
let modelPrompts: string[];
let server: http.Server;
let base: string;
let page: { pageId: string; leadId: string; sectionId: string; sourceCitation: string; unsourced: string };

const LOCAL: Omit<BoardRouteContext, 'recordAudit'> = {
  actorId: 'local-operator',
  listener: 'local',
  loopbackToken: null,
  websiteSession: null,
};

async function board(
  method: 'GET' | 'POST' | 'PUT',
  pathname: string,
  body?: unknown,
  context: Partial<BoardRouteContext> = {},
) {
  const route = createWikiBoardRoute({ db: () => db, library: () => library, suggestions, now: () => now });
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
  }) as unknown as http.IncomingMessage;
  await route.handle(method, pathname, req, res, {
    ...LOCAL,
    recordAudit: (input) => audits.push(input as unknown as Record<string, unknown>),
    ...context,
  });
  return { status, body: JSON.parse(text) as Record<string, any> };
}

async function call(op: string, body: Record<string, unknown>, bearer: string) {
  const response = await fetch(`${base}/wiki/${op}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

let ids = 0;
const requestId = () => `test-request-${(ids += 1)}`;

function comment(text = '这句太笼统，写清楚是哪一年。') {
  const view = readPage(db, page.pageId)!;
  const paragraph = view.sections.find((section) => section.id === page.sectionId)!.paragraphs[0]!;
  const full = paragraph.segments.map((segment) => ('text' in segment ? segment.text : '')).join('');
  return board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, {
    requestId: requestId(),
    kind: 'comment',
    paragraphId: paragraph.id,
    start: 0,
    end: full.length,
    comment: text,
  });
}

function run(index = inserted.length - 1) {
  const task = inserted[index]!;
  return {
    bearer: `token-run-${task.request.id}`,
    basis: { kind: 'suggestion', taskId: task.request.id as string },
  };
}

function sectionVersion(): number {
  return (db.prepare('SELECT version FROM sections WHERE id = ?').get(page.sectionId) as { version: number }).version;
}

function sectionText(): string {
  const view = readPage(db, page.pageId)!;
  return view.sections
    .find((section) => section.id === page.sectionId)!
    .paragraphs.map((p) => p.segments.map((segment) => ('text' in segment ? segment.text : '')).join(''))
    .join('\n');
}

async function propose(text: string, index?: number) {
  const { bearer, basis } = run(index);
  return call(
    'propose_section',
    {
      pageId: page.pageId,
      sectionId: page.sectionId,
      baseVersion: sectionVersion(),
      heading: 'Habits',
      paragraphs: [[{ text, citations: [page.sourceCitation] }]],
      summary: '写清楚年份',
      basis,
    },
    bearer,
  );
}

beforeEach(async () => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-suggestions-'));
  const article = path.join(fixture.root, 'kb', 'epub', 'Invented Magazine', 'a1.html');
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(
    article,
    '<title>Glass frogs</title><p>Glass frogs hide their blood in the liver.</p><p>They sleep by day.</p>',
  );
  fs.writeFileSync(
    path.join(path.dirname(article), 'a2.html'),
    '<title>Tree frogs</title><p>Glass frogs are small tree frogs of Central America.</p>',
  );
  db = openWikiDb(':memory:');
  library = new Library(db, () => path.join(fixture.root, 'kb', 'epub'));
  library.refreshInventory();
  now = NOW;
  suggestionsOn = true;
  tasks = new Map();
  inserted = [];
  stopped = [];
  audits = [];
  modelPrompts = [];
  suggestions = createSuggestions({
    db: () => db,
    settings: () => ({ on: suggestionsOn, agentGroupId: 'soul_agent' }),
    isWikiGroup: (group) => group === 'soul_agent',
    agent: {
      runTask(agentGroupId, request) {
        const sessionId = `run-${request.id}`;
        inserted.push({ agentGroupId, request: request as unknown as Record<string, any> });
        tasks.set(request.id, {
          id: request.id,
          seriesId: null,
          status: 'pending',
          recurrence: null,
          content: '{}',
          sessionId,
        });
        return { sessionId, taskId: request.id, created: true };
      },
      stopTask(_group, _session, taskId) {
        stopped.push(taskId);
      },
    },
    query: {
      listTasks: (_group, sessionId, filter) =>
        [...tasks.values()].filter((task) => task.sessionId === sessionId && task.id === filter.seriesOrId),
    },
  });
  const handler = createWikiServiceHandler({
    resolveBearerIdentity: (bearer) =>
      bearer.startsWith('token-run-')
        ? { agentGroupId: 'soul_agent', sessionId: `run-${bearer.slice('token-run-'.length)}` }
        : { agentGroupId: 'soul_agent', sessionId: 'sess-soul' },
    db: () => db,
    library: () => library,
    isWikiGroup: (group) => group === 'soul_agent',
    now: () => now,
    hostInbound: () => null,
    suggestions,
    models: {
      async structuredTurn(_group, request) {
        modelPrompts.push(request.prompt);
        const indexes = [...request.prompt.matchAll(/<item index="(\d+)">/g)].map((match) => Number(match[1]));
        return { sentences: indexes.map((index) => ({ index, supported: true, missing: '' })) };
      },
    },
  });
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const created = createPage(db, { title: 'Glass frogs', basis: AGREED }, NOW);
  const source = citeLibrary(
    db,
    library,
    { pageId: created.pageId, path: 'Invented Magazine/a1.html', n: 0, basis: AGREED, createdBy: 'soul_agent' },
    NOW,
  );
  const unsourced = citeUnsourced(
    db,
    { pageId: created.pageId, note: 'General knowledge', basis: AGREED, createdBy: 'soul_agent' },
    NOW,
  );
  const lead = writeSection(
    db,
    {
      pageId: created.pageId,
      baseVersion: 1,
      heading: null,
      paragraphs: [[{ text: 'Glass frogs are small tree frogs.', citations: [unsourced.citationId] }]],
      summary: 'lead',
      basis: AGREED,
    },
    NOW,
  );
  const section = writeSection(
    db,
    {
      pageId: created.pageId,
      baseVersion: lead.pageVersion,
      heading: 'Habits',
      paragraphs: [[{ text: 'They hide their blood.', citations: [source.citationId] }]],
      summary: 'habits',
      basis: AGREED,
    },
    NOW,
  );
  page = {
    pageId: created.pageId,
    leadId: lead.sectionId,
    sectionId: section.sectionId,
    sourceCitation: source.citationId,
    unsourced: unsourced.citationId,
  };
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('a comment on a page', () => {
  it('only starts a task in Soul’s own isolated run, which says nothing in any chat', async () => {
    const created = await comment();
    expect(created.status).toBe(200);
    expect(created.body.suggestion).toMatchObject({ status: 'working', quote: 'They hide their blood.' });
    expect(inserted).toHaveLength(1);
    const { agentGroupId, request } = inserted[0]!;
    expect(agentGroupId).toBe('soul_agent');
    expect(request.session).toEqual({ kind: 'isolated-run', runKey: request.id });
    expect(request.suppressResultText).toBe(true);
    expect(request.prompt).toContain('这句太笼统，写清楚是哪一年。');
    expect(request.prompt).toContain('do not call send_message');
    expect(audits).toMatchObject([{ action: 'wiki_comment', status: 'succeeded' }]);
  });

  it('answers a repeated request with the comment it already made, starting no second task', async () => {
    const body = {
      requestId: 'test-request-same',
      kind: 'comment',
      paragraphId: readPage(db, page.pageId)!.sections[1]!.paragraphs[0]!.id,
      start: 0,
      end: 4,
      comment: '再说清楚',
    };
    const first = await board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, body);
    const second = await board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, body);
    expect(second.body.suggestion.id).toBe(first.body.suggestion.id);
    expect(inserted).toHaveLength(1);
  });

  it('keeps Soul’s change as a proposal: the page text does not change until the user accepts', async () => {
    await comment();
    const before = sectionText();
    const proposed = await propose('In 2015 they were seen hiding their blood.');
    expect(proposed.status).toBe(200);
    expect(sectionText()).toBe(before);
    const listed = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    expect(listed.body.suggestions[0]).toMatchObject({
      status: 'proposed',
      proposal: {
        before: 'They hide their blood.[1]',
        after: 'In 2015 they were seen hiding their blood.[1]',
        citations: [{ number: 1, kind: 'library' }],
        stale: false,
      },
    });
    const id = listed.body.suggestions[0].id as string;
    const accepted = await board('POST', `/api/runtime-board/wiki/suggestions/${id}/accept`, {
      requestId: 'test-request-accept',
      proposalId: listed.body.suggestions[0].proposal.id,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.suggestion.status).toBe('accepted');
    expect(sectionText()).toBe('In 2015 they were seen hiding their blood.');
    const change = db.prepare(`SELECT cause, cause_ref FROM changes ORDER BY at DESC, rowid DESC LIMIT 1`).get() as {
      cause: string;
      cause_ref: string;
    };
    expect(change.cause).toBe('suggestion');
    expect(JSON.parse(change.cause_ref)).toMatchObject({ suggestionId: id, acceptedBy: 'local-operator' });
    const again = await board('POST', `/api/runtime-board/wiki/suggestions/${id}/accept`, {
      requestId: 'test-request-accept',
      proposalId: listed.body.suggestions[0].proposal.id,
    });
    expect(again.status).toBe(200);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM changes WHERE cause = 'suggestion'`).get() as { n: number }).n).toBe(
      1,
    );
  });

  it('keeps a hand-edited section protected after the user accepts a suggestion', async () => {
    const paragraph = readPage(db, page.pageId)!.sections.find((section) => section.id === page.sectionId)!
      .paragraphs[0];
    const edit = await board('PUT', `/api/runtime-board/wiki/blocks/${paragraph.id}`, {
      requestId: requestId(),
      version: paragraph.version,
      segments: [{ t: 'Edited by the reader.' }, { c: page.sourceCitation }],
    });
    expect(edit.status).toBe(200);
    await comment();
    await propose('Accepted wording.');
    const list = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    const suggestion = list.body.suggestions[0];
    const accepted = await board('POST', `/api/runtime-board/wiki/suggestions/${suggestion.id}/accept`, {
      requestId: requestId(),
      proposalId: suggestion.proposal.id,
    });
    expect(accepted.status).toBe(200);
    expect(() =>
      writeSection(
        db,
        {
          pageId: page.pageId,
          sectionId: page.sectionId,
          baseVersion: sectionVersion(),
          heading: 'Habits',
          paragraphs: [[{ text: 'Direct rewrite.', citations: [page.sourceCitation] }]],
          summary: 'rewrite',
          basis: AGREED,
        },
        NOW,
      ),
    ).toThrow(expect.objectContaining({ code: 'hand-edited' }));
    expect(sectionText()).toBe('Accepted wording.');
  });

  it('does not overwrite a section that changed after Soul read it, and asks for a refresh', async () => {
    await comment();
    await propose('In 2015 they were seen hiding their blood.');
    writeSection(
      db,
      {
        pageId: page.pageId,
        sectionId: page.sectionId,
        baseVersion: sectionVersion(),
        heading: 'Habits',
        paragraphs: [[{ text: 'They hide their blood in the liver.', citations: [page.sourceCitation] }]],
        summary: 'meanwhile',
        basis: AGREED,
      },
      NOW,
    );
    const listed = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    const suggestion = listed.body.suggestions[0];
    expect(suggestion.proposal.stale).toBe(true);
    const accepted = await board('POST', `/api/runtime-board/wiki/suggestions/${suggestion.id}/accept`, {
      requestId: requestId(),
      proposalId: suggestion.proposal.id,
    });
    expect(accepted.status).toBe(409);
    expect(accepted.body.error).toBe('stale-version');
    expect(sectionText()).toBe('They hide their blood in the liver.');
    expect(
      (await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`)).body.suggestions[0].status,
    ).toBe('proposed');
  });

  it('fails a task with nothing to show after ten minutes; a redo runs again and names what was not accepted', async () => {
    await comment();
    await propose('A first try.');
    let listed = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    const id = listed.body.suggestions[0].id as string;
    const redo = await board('POST', `/api/runtime-board/wiki/suggestions/${id}/redo`, {
      requestId: requestId(),
      attempts: 1,
    });
    expect(redo.status).toBe(200);
    expect(inserted).toHaveLength(2);
    expect(inserted[1]!.request.prompt).toContain('was not accepted');
    expect(inserted[1]!.request.prompt).toContain('A first try.[1]');

    now = new Date(NOW.getTime() + SUGGESTION_DEADLINE_MS + 60_000);
    suggestions.tick(now);
    listed = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    expect(listed.body.suggestions[0]).toMatchObject({ status: 'failed', error: 'deadline', attempts: 2 });
    expect(stopped).toEqual([inserted[1]!.request.id]);
    expect((await propose('Too late.', 1)).status).toBe(403);
    const again = await board('POST', `/api/runtime-board/wiki/suggestions/${id}/redo`, {
      requestId: requestId(),
      attempts: 2,
    });
    expect(again.body.suggestion).toMatchObject({ status: 'working', attempts: 3 });
    expect(inserted[2]!.request.prompt).toContain('A first try.[1]');
  });

  it('refuses a comment basis from Soul’s chat, for another task’s page, for direct writes and once switched off', async () => {
    await comment();
    const { bearer, basis } = run();
    expect(
      (
        await call(
          'propose_section',
          {
            pageId: page.pageId,
            sectionId: page.sectionId,
            baseVersion: 1,
            heading: 'Habits',
            paragraphs: [],
            summary: 'x',
            basis,
          },
          'token-soul',
        )
      ).status,
    ).toBe(403);
    expect(
      (await call('finish_job', { reason: 'x', basis: { kind: 'suggestion', taskId: 'invented' } }, bearer)).status,
    ).toBe(403);
    expect((await call('create_page', { title: 'Another', basis }, bearer)).status).toBe(403);
    const other = createPage(db, { title: 'Other page', basis: AGREED }, NOW);
    expect((await call('cite', { pageId: other.pageId, kind: 'unsourced', note: 'x', basis }, bearer)).status).toBe(
      403,
    );
    expect((await call('cite', { pageId: page.pageId, kind: 'unsourced', note: 'x', basis }, bearer)).status).toBe(200);
    expect(
      (await call('finish_job', { reason: 'x', basis: { messageId: 'in-1', kind: 'agreed' } }, 'token-soul')).status,
    ).toBe(403);
    suggestionsOn = false;
    const off = await propose('Off.');
    expect(off.status).toBe(403);
    expect(off.body.error).toMatch(/switched off/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 0 });
  });

  it('refuses the panel writes without a person signed in', async () => {
    const paragraphId = readPage(db, page.pageId)!.sections[1]!.paragraphs[0]!.id;
    const body = { requestId: requestId(), kind: 'comment', paragraphId, start: 0, end: 4, comment: 'x' };
    const anonymous = await board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, body, {
      listener: 'public',
      websiteSession: null,
    });
    expect(anonymous.status).toBe(403);
    expect(anonymous.body.error).toBe('website_login_required');
    const machine = await board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, body, {
      listener: 'public',
      websiteSession: { username: 'robot', provider: 'token', humanSession: false },
    });
    expect(machine.status).toBe(403);
    expect(inserted).toHaveLength(0);
    const person = await board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, body, {
      listener: 'public',
      websiteSession: { username: 'owner', provider: 'passkey', humanSession: true },
    });
    expect(person.status).toBe(200);
  });

  it('refuses a new comment while the switch is off', async () => {
    suggestionsOn = false;
    const refused = await comment();
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('suggestions-off');
    expect(inserted).toHaveLength(0);
  });
});

describe('finding a source', () => {
  async function findSource() {
    const created = await board('POST', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`, {
      requestId: requestId(),
      kind: 'find-source',
      citationId: page.unsourced,
    });
    expect(created.status).toBe(200);
    return created.body.suggestion as { id: string };
  }

  it('puts the found source in place of the unsourced citation under the same number', async () => {
    const numberBefore = readPage(db, page.pageId)!.sections[0]!.paragraphs[0]!.segments[1];
    const suggestion = await findSource();
    expect(inserted[0]!.request.prompt).toContain('Glass frogs are small tree frogs.');
    const { bearer, basis } = run();
    const proposed = await call(
      'propose_source',
      {
        citationId: page.unsourced,
        kind: 'library',
        path: 'Invented Magazine/a2.html',
        n: 0,
        summary: '找到出处',
        basis,
      },
      bearer,
    );
    expect(proposed.status).toBe(200);
    expect(modelPrompts.at(-1)).toContain('Glass frogs are small tree frogs.');
    expect(modelPrompts.at(-1)).toContain('Glass frogs are small tree frogs of Central America.');
    expect(readPage(db, page.pageId)!.sections[0]!.paragraphs[0]!.segments[1]).toEqual(numberBefore);
    const listed = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    const accepted = await board('POST', `/api/runtime-board/wiki/suggestions/${suggestion.id}/accept`, {
      requestId: requestId(),
      proposalId: listed.body.suggestions[0].proposal.id,
    });
    expect(accepted.status).toBe(200);
    const after = readPage(db, page.pageId)!.sections[0]!.paragraphs[0]!.segments[1] as {
      citation: { id: string; number: number; kind: string };
    };
    expect(after.citation).toMatchObject({
      id: page.unsourced,
      number: (numberBefore as { citation: { number: number } }).citation.number,
      kind: 'library',
    });
  });

  it('leaves the unsourced citation as it is when Soul finds nothing', async () => {
    await findSource();
    const { bearer, basis } = run();
    expect((await call('finish_job', { reason: '书库和对话里都没有说这件事的段落', basis }, bearer)).status).toBe(200);
    const listed = await board('GET', `/api/runtime-board/wiki/pages/${page.pageId}/suggestions`);
    expect(listed.body.suggestions[0]).toMatchObject({ status: 'failed', note: '书库和对话里都没有说这件事的段落' });
    expect(db.prepare('SELECT kind FROM citations WHERE id = ?').get(page.unsourced)).toEqual({ kind: 'unsourced' });
  });
});
