import type Database from 'better-sqlite3';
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
vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => ({ id, name: id === 'qa_book_a' ? '读书话题' : id }),
}));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: () => undefined, getAllSessions: () => [] }));

import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import { createWikiBoardRoute } from './board-route.js';
import { citationDetail, citeLibrary } from './citations.js';
import { openWikiDb } from './db.js';
import { checkParagraph } from './edits.js';
import { Library } from './library.js';
import {
  citationsById,
  createPage,
  previewSectionRewrite,
  readPage,
  WikiInputError,
  writeSection,
  type WriteBasis,
} from './store.js';
import type { WebFetcher } from './web-fetch.js';

const NOW = new Date('2026-11-19T12:00:00.000Z');
const BASIS: WriteBasis = {
  kind: 'agreed',
  agentGroupId: 'qa_book_a',
  sessionId: 'sess-a',
  messageId: 'in-1',
  text: '好，记吧',
  at: '2026-11-19T11:00:00.000Z',
};
const OWNER: Partial<BoardRouteContext> = {
  listener: 'public',
  websiteSession: { username: 'owner', provider: 'passkey', humanSession: true },
};

let db: Database.Database;
let library: Library;
let audits: Record<string, unknown>[];
let fetched: string[];
let fetcher: WebFetcher;
let page: { pageId: string; leadId: string; sectionId: string; cite1: string; cite2: string };
let ids = 0;
const requestId = () => `edit-request-${(ids += 1)}`;

async function board(method: string, pathname: string, body?: unknown, context: Partial<BoardRouteContext> = OWNER) {
  const route = createWikiBoardRoute({ db: () => db, library: () => library, now: () => NOW, fetchWeb: fetcher });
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
  await route.handle(method, pathname.split('?')[0]!, req, res, {
    actorId: '',
    listener: 'local',
    loopbackToken: null,
    websiteSession: null,
    recordAudit: (input) => audits.push(input as unknown as Record<string, unknown>),
    ...context,
  });
  return { status, body: JSON.parse(text) as Record<string, any> };
}

const API = '/api/runtime-board/wiki/';

function section(id = page.sectionId) {
  return readPage(db, page.pageId)!.sections.find((entry) => entry.id === id);
}

function save(segments: unknown, version?: number, context?: Partial<BoardRouteContext>) {
  const paragraph = section()!.paragraphs[0]!;
  return board(
    'PUT',
    `${API}blocks/${paragraph.id}`,
    { requestId: requestId(), version: version ?? paragraph.version, segments },
    context,
  );
}

beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-edits-'));
  const article = path.join(fixture.root, 'kb', 'epub', 'Invented Magazine', 'a1.html');
  fs.mkdirSync(path.dirname(article), { recursive: true });
  fs.writeFileSync(
    article,
    '<title>Glass frogs</title><p>Glass frogs hide their blood in the liver.</p><p>They sleep by day.</p>',
  );
  db = openWikiDb(':memory:');
  library = new Library(db, () => path.join(fixture.root, 'kb', 'epub'));
  library.refreshInventory();
  audits = [];
  fetched = [];
  fetcher = async (url) => {
    fetched.push(url);
    return new Response(
      '<html><head><title>Frog notes</title><script>x()</script></head><body><p>First paragraph.</p><p>Second paragraph.</p></body></html>',
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  };
  const { pageId } = createPage(db, { title: 'Glass frogs', basis: BASIS }, NOW);
  const cite1 = citeLibrary(
    db,
    library,
    { pageId, path: 'Invented Magazine/a1.html', n: 0, basis: BASIS, createdBy: 'qa_book_a' },
    NOW,
  ).citationId;
  const cite2 = citeLibrary(
    db,
    library,
    { pageId, path: 'Invented Magazine/a1.html', n: 1, basis: BASIS, createdBy: 'qa_book_a' },
    NOW,
  ).citationId;
  const lead = writeSection(
    db,
    {
      pageId,
      baseVersion: 1,
      heading: null,
      paragraphs: [[{ text: 'Glass frogs are see-through.', citations: [cite1, cite1] }]],
      summary: '导语',
      basis: BASIS,
    },
    NOW,
  );
  const habits = writeSection(
    db,
    {
      pageId,
      baseVersion: lead.pageVersion,
      heading: 'Habits',
      paragraphs: [[{ text: 'They sleep by day.', citations: [cite2] }]],
      summary: '新增这一节',
      basis: BASIS,
    },
    NOW,
  );
  page = { pageId, leadId: lead.sectionId, sectionId: habits.sectionId, cite1, cite2 };
});

afterEach(() => {
  db.close();
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('saving a paragraph by hand', () => {
  it('stores one marker per source per sentence for generated and hand-edited paragraphs', async () => {
    const stored = (sectionId: string) =>
      (db.prepare('SELECT content FROM blocks WHERE section_id = ?').get(sectionId) as { content: string }).content;
    expect(JSON.parse(stored(page.leadId))).toEqual([{ t: 'Glass frogs are see-through.' }, { c: page.cite1 }]);
    const a = { c: page.cite1 },
      b = { c: page.cite2 };
    const first = { t: 'The frogs sleep.' },
      next = { t: 'They wake.' };
    expect((await save([first, b, a, b, next, b, b])).status).toBe(200);
    expect(JSON.parse(stored(page.sectionId))).toEqual([first, b, a, next, b]);
  });

  it('stores what the editor and the plain text box send as the same checked segments', () => {
    const citations = citationsById(db, page.pageId);
    const rich = checkParagraph(citations, [{ t: 'They sleep ' }, { t: 'by day.' }, { c: page.cite2 }, { t: '' }]);
    const plain = checkParagraph(citations, [{ t: 'They sleep by day.' }, { c: page.cite2 }]);
    expect(rich).toEqual(plain);
    expect(rich).toEqual([{ t: 'They sleep by day.' }, { c: page.cite2 }]);
  });

  it('keeps pasted marker-like text and line breaks as plain text', () => {
    const citations = citationsById(db, page.pageId);
    expect(checkParagraph(citations, [{ t: 'See [1]\nand <b>this</b>.' }])).toEqual([
      { t: 'See [1] and <b>this</b>.' },
    ]);
  });

  it('refuses a citation of another page, an unknown segment and a paragraph without text', () => {
    const other = createPage(db, { title: 'Tree frogs', basis: BASIS }, NOW).pageId;
    const foreign = citeLibrary(
      db,
      library,
      { pageId: other, path: 'Invented Magazine/a1.html', n: 0, basis: BASIS, createdBy: 'qa_book_a' },
      NOW,
    ).citationId;
    const citations = citationsById(db, page.pageId);
    expect(() => checkParagraph(citations, [{ t: 'x' }, { c: foreign }])).toThrow(WikiInputError);
    expect(() => checkParagraph(citations, [{ t: 'x', c: page.cite1 }])).toThrow(/segment/);
    expect(() => checkParagraph(citations, [{ c: page.cite1 }, { t: '  ' }])).toThrow(/text/);
  });

  it('saves, marks the paragraph hand-edited and records a hand-edit change', async () => {
    const response = await save([{ t: 'They sleep by day, folded on leaves.' }, { c: page.cite2 }]);
    expect(response.status).toBe(200);
    const paragraph = section()!.paragraphs[0]!;
    expect(paragraph.handEdited).toBe(true);
    expect(paragraph.segments[0]).toEqual({ text: 'They sleep by day, folded on leaves.' });
    const changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    expect(changes[0]).toMatchObject({
      section: 'Habits',
      because: { kind: 'hand-edit' },
      before: 'They sleep by day.[1]',
      after: 'They sleep by day, folded on leaves.[1]',
      revertible: true,
    });
    expect(audits.at(-1)).toMatchObject({ action: 'wiki_hand_edit', status: 'succeeded' });
  });

  it('lets a new sentence go without a citation and does not mark it unsourced', async () => {
    const before = (db.prepare('SELECT COUNT(*) AS n FROM citations').get() as { n: number }).n;
    const response = await save([{ t: 'They sleep by day.' }, { c: page.cite2 }, { t: 'Their eggs hang over water.' }]);
    expect(response.status).toBe(200);
    expect((db.prepare('SELECT COUNT(*) AS n FROM citations').get() as { n: number }).n).toBe(before);
    expect(readPage(db, page.pageId)!.citations.some((citation) => citation.kind === 'unsourced')).toBe(false);
  });

  it('refuses a stale paragraph version without writing', async () => {
    const response = await save([{ t: 'Rewritten.' }], 7);
    expect(response.status).toBe(409);
    expect(response.body.error).toBe('stale-version');
    expect(section()!.paragraphs[0]!.segments[0]).toEqual({ text: 'They sleep by day.' });
  });

  it('refuses a write without a person signed in', async () => {
    for (const context of [
      { listener: 'public', websiteSession: null },
      { listener: 'public', websiteSession: { username: 'robot', provider: 'token', humanSession: false } },
    ] as Partial<BoardRouteContext>[]) {
      const response = await save([{ t: 'Rewritten.' }], undefined, context);
      expect(response.status).toBe(403);
      expect(response.body.error).toBe('website_login_required');
    }
    expect(section()!.paragraphs[0]!.handEdited).toBe(false);
  });

  it('answers a repeated operation id with the first result and writes once', async () => {
    const paragraph = section()!.paragraphs[0]!;
    const body = { requestId: 'edit-repeat-1', version: paragraph.version, segments: [{ t: 'Once.' }] };
    const first = await board('PUT', `${API}blocks/${paragraph.id}`, body);
    const second = await board('PUT', `${API}blocks/${paragraph.id}`, body);
    expect(second.body).toEqual(first.body);
    const changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    expect(changes.filter((change) => change.because.kind === 'hand-edit')).toHaveLength(1);
  });

  it('refuses to replay a repeated operation id whose kept result has another shape', async () => {
    const paragraph = section()!.paragraphs[0]!;
    const body = { requestId: 'edit-repeat-2', version: paragraph.version, segments: [{ t: 'Once.' }] };
    await board('PUT', `${API}blocks/${paragraph.id}`, body);
    db.prepare(`UPDATE panel_writes SET result = '{"saved":true}' WHERE request_id = 'edit-repeat-2'`).run();
    const second = await board('PUT', `${API}blocks/${paragraph.id}`, body);
    expect(second.status).toBe(409);
  });

  it("refuses Soul's later rewrite of a hand-edited section, while a proposal still works", async () => {
    await save([{ t: 'Edited by hand.' }]);
    const current = section()!;
    const rewrite = {
      pageId: page.pageId,
      sectionId: page.sectionId,
      baseVersion: current.version,
      heading: 'Habits',
      paragraphs: [[{ text: 'Soul rewrites it.', citations: [page.cite2] }]],
      summary: '改写',
      basis: BASIS,
    };
    expect(() => writeSection(db, rewrite, NOW)).toThrow(expect.objectContaining({ code: 'hand-edited' }));
    expect(previewSectionRewrite(db, rewrite).after).toBe('Soul rewrites it.[1]');
  });
});

describe('the change list and revert', () => {
  it('lists changes by section, newest first, with each cause', async () => {
    const changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    expect(changes.map((change) => [change.section, change.lead, change.because.kind])).toEqual([
      ['Habits', false, 'discussion'],
      [null, true, 'discussion'],
      [null, false, 'agreed'],
    ]);
    expect(changes[0].because.topic).toBe('读书话题');
    expect(changes[2].revertible).toBe(false);
  });

  it('puts the section back to before the change and records the revert as a change', async () => {
    await save([{ t: 'Edited by hand.' }, { c: page.cite2 }]);
    let changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    const edit = changes[0];
    const response = await board('POST', `${API}changes/${edit.id}/revert`, {
      requestId: requestId(),
      sectionVersion: edit.sectionVersion,
    });
    expect(response.status).toBe(200);
    expect(section()!.paragraphs[0]!.segments).toEqual([
      { text: 'They sleep by day.' },
      { citation: expect.objectContaining({ id: page.cite2 }) },
    ]);
    changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    expect(changes[0]).toMatchObject({
      because: { kind: 'revert', revertOfAt: edit.at },
      before: 'Edited by hand.[1]',
      after: 'They sleep by day.[1]',
    });
    expect(changes).toHaveLength(5);
  });

  it('reverts a change recorded before changes kept their paragraphs', async () => {
    db.prepare('UPDATE changes SET before_blocks = NULL, after_blocks = NULL').run();
    const second = writeSection(
      db,
      {
        pageId: page.pageId,
        sectionId: page.sectionId,
        baseVersion: section()!.version,
        heading: 'Habits',
        paragraphs: [[{ text: 'They hunt at night.', citations: [page.cite2] }]],
        summary: '补充',
        basis: BASIS,
      },
      NOW,
    );
    db.prepare('UPDATE changes SET before_blocks = NULL, after_blocks = NULL').run();
    const changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    expect(changes[0].revertible).toBe(true);
    expect(changes[0]).toMatchObject({ before: 'They sleep by day.[1]', after: 'They hunt at night.[1]' });
    const response = await board('POST', `${API}changes/${changes[0].id}/revert`, {
      requestId: requestId(),
      sectionVersion: second.sectionVersion,
    });
    expect(response.status).toBe(200);
    expect(section()!.paragraphs[0]!.segments[0]).toEqual({ text: 'They sleep by day.' });
  });

  it('reverting the change that made a section takes the section off the page', async () => {
    const changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    const response = await board('POST', `${API}changes/${changes[0].id}/revert`, {
      requestId: requestId(),
      sectionVersion: changes[0].sectionVersion,
    });
    expect(response.status).toBe(200);
    expect(section()).toBeUndefined();
  });

  it('refuses a revert when the section changed since the list was read', async () => {
    const changes = (await board('GET', `${API}pages/${page.pageId}/changes`)).body.changes as any[];
    await save([{ t: 'Edited meanwhile.' }]);
    const response = await board('POST', `${API}changes/${changes[0].id}/revert`, {
      requestId: requestId(),
      sectionVersion: changes[0].sectionVersion,
    });
    expect(response.status).toBe(409);
    expect(section()!.paragraphs[0]!.segments[0]).toEqual({ text: 'Edited meanwhile.' });
  });
});

describe('adding a citation from the panel', () => {
  it('cites a library paragraph the user picked', async () => {
    const docId = library.docByPath('Invented Magazine/a1.html')!.docId;
    const body = { requestId: requestId(), kind: 'library', docId, n: 1 };
    const route = `${API}pages/${page.pageId}/citations`;
    const response = await board('POST', route, body);
    expect(response.status).toBe(200);
    expect(response.body.citation).toMatchObject({ kind: 'library', number: 1 });
    expect((await board('POST', route, body)).body).toEqual(response.body);
    db.prepare('UPDATE panel_writes SET result = ? WHERE request_id = ?').run('{', body.requestId);
    expect((await board('POST', route, body)).body.error).toBe('request-reused');
  });

  it('fetches a web page, keeps the snapshot and cites one paragraph without fetching again', async () => {
    const body = { requestId: requestId(), url: 'https://example.org/frogs#part' };
    const fetchedPage = await board('POST', `${API}web/fetch`, body);
    expect((await board('POST', `${API}web/fetch`, body)).body).toEqual(fetchedPage.body);
    db.prepare('UPDATE panel_writes SET result = ? WHERE request_id = ?').run(
      JSON.stringify({ snapshotId: fetchedPage.body.snapshotId }),
      body.requestId,
    );
    expect((await board('POST', `${API}web/fetch`, body)).body.error).toBe('request-reused');
    expect(fetchedPage.status).toBe(200);
    expect(fetchedPage.body).toMatchObject({ title: 'Frog notes', url: 'https://example.org/frogs' });
    expect(fetchedPage.body.paragraphs.map((p: any) => p.text)).toEqual(['First paragraph.', 'Second paragraph.']);
    const cited = await board('POST', `${API}pages/${page.pageId}/citations`, {
      requestId: requestId(),
      kind: 'web',
      snapshotId: fetchedPage.body.snapshotId,
      n: 1,
    });
    expect(cited.status).toBe(200);
    fetcher = async () => new Response('', { status: 404 });
    expect(citationDetail(db, library, cited.body.citation.id)).toMatchObject({
      kind: 'web',
      text: 'Second paragraph.',
      url: 'https://example.org/frogs',
      pageTitle: 'Frog notes',
    });
    expect(fetched).toEqual(['https://example.org/frogs']);
  });

  it('checks the address is public before fetching, and refuses user names and other schemes', async () => {
    fetcher = undefined as unknown as WebFetcher;
    for (const url of ['http://127.0.0.1:9/', 'http://169.254.169.254/latest/meta-data', 'http://localhost/']) {
      const response = await board('POST', `${API}web/fetch`, { requestId: requestId(), url });
      expect(response.status, url).toBe(400);
      expect(response.body.error).toBe('url-refused');
    }
    for (const url of ['https://user:secret@example.org/', 'file:///etc/passwd', 'ftp://example.org/']) {
      const response = await board('POST', `${API}web/fetch`, { requestId: requestId(), url });
      expect(response.body.error, url).toBe('url-refused');
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM web_snapshots').get()).toEqual({ n: 0 });
  });

  it('refuses a fetch without a person signed in', async () => {
    const response = await board(
      'POST',
      `${API}web/fetch`,
      { requestId: requestId(), url: 'https://example.org/' },
      { listener: 'public', websiteSession: null },
    );
    expect(response.status).toBe(403);
    expect(fetched).toEqual([]);
  });
});
