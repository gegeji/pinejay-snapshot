import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyWriteOp } from '../db/dispatch.js';
import { draftContentSha256, listDraftVersions } from '../db/draft-versions.js';
import { getWritableDb } from '../db/connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from '../db/test-support.js';
import { setDraftSkip } from '../db/writes-drafts.js';
import { addStatements } from '../db/statements.js';
import { chronicleDraftRoute, MAX_DRAFT_CHARS, type DraftRouteDeps } from './routes.js';

const TEXT = '第一段。\n\n第二段。';
let content = TEXT;
let dir: string;

const deps = (): DraftRouteDeps => ({
  apply: async (input) => applyWriteOp(input),
  readLibrary: async () => ({
    folderId: 'book',
    books: [],
    articles: [
      {
        id: 'a1',
        title: '标题',
        content,
        folderId: 'book',
        updateTime: 100,
        titleUpdateTime: 0,
        folderIdUpdateTime: 0,
        createTime: 50,
        variants: null,
      },
    ],
  }),
  bookName: () => '示例书',
  configured: () => true,
});

async function call(method: string, url: string, body?: unknown, over: Partial<DraftRouteDeps> = {}) {
  const req = Object.assign(
    Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))], { objectMode: true }),
    { url, method },
  );
  const out = { status: 0, body: '' };
  const res = Object.assign(new EventEmitter(), {
    writeHead: (status: number) => {
      out.status = status;
    },
    end: (text: string) => {
      out.body = text;
    },
  });
  const recordAudit = vi.fn();
  const handled = await chronicleDraftRoute({ ...deps(), ...over }).handle(
    method,
    url.split('?')[0]!,
    req as never,
    res as never,
    {
      actorId: 'owner-session',
      recordAudit,
      listener: 'public',
      loopbackToken: null,
      websiteSession: null,
    },
  );
  return {
    handled,
    status: out.status,
    json: out.body ? (JSON.parse(out.body) as Record<string, any>) : {},
    recordAudit,
  };
}

beforeEach(() => {
  content = TEXT;
  dir = setupChronicleTestDb('draft-routes-').testDir;
});
afterEach(() => teardownChronicleTestDb(dir));

describe('draft routes', () => {
  it('reads without writing anything', async () => {
    const { json } = await call('GET', '/api/chronicle/drafts');
    expect(json.items.map((i: { articleId: string }) => i.articleId)).toEqual(['a1']);
    await call('GET', '/api/chronicle/drafts/item?article=a1');
    expect(getWritableDb().prepare('SELECT COUNT(*) AS n FROM fragments').get()).toEqual({ n: 0 });
  });

  it('returns pending and skipped drafts newest first with stable article order for tied edits', async () => {
    const library = (await deps().readLibrary())!;
    const article = library.articles[0]!;
    const articles = [
      { id: 'middle-b', updateTime: 20 },
      { id: 'skip-old', updateTime: 1 },
      { id: 'oldest', updateTime: 10 },
      { id: 'newest', updateTime: 30 },
      { id: 'skip-new', updateTime: 40 },
      { id: 'middle-a', updateTime: 20 },
    ].map((fields) => ({ ...article, ...fields }));
    for (const id of ['skip-old', 'skip-new']) {
      setDraftSkip(`purewriter:${id}`, draftContentSha256(article.content), 'user');
    }
    for (const input of [articles, [...articles].reverse()]) {
      const { status, json } = await call('GET', '/api/chronicle/drafts', undefined, {
        readLibrary: async () => ({ ...library, articles: input }),
      });
      expect(status).toBe(200);
      expect(json.items.map((row: { articleId: string }) => row.articleId)).toEqual([
        'newest',
        'middle-a',
        'middle-b',
        'oldest',
      ]);
      expect(json.skipped.map((row: { articleId: string }) => row.articleId)).toEqual(['skip-new', 'skip-old']);
    }
  });

  it('stores the Host copy of the text, under the signed-in actor', async () => {
    const { status, recordAudit } = await call('POST', '/api/chronicle/draft-actions/commit', {
      articleId: 'a1',
      contentSha256: draftContentSha256(TEXT),
      baseVersion: 0,
      text: '浏览器发来的其他文字',
      actor: 'someone-else',
    });
    expect(status).toBe(200);
    const row = getWritableDb().prepare('SELECT raw_text FROM fragments').get() as { raw_text: string };
    expect(row.raw_text).toBe(TEXT);
    expect(listDraftVersions(getWritableDb(), 'purewriter:a1')[0]!.committed_by).toBe('owner-session');
    expect(recordAudit).toHaveBeenCalled();
  });

  it('hands a committed version on for a reply', async () => {
    const afterCommit = vi.fn();
    await call(
      'POST',
      '/api/chronicle/draft-actions/commit',
      { articleId: 'a1', contentSha256: draftContentSha256(TEXT), baseVersion: 0 },
      { afterCommit },
    );
    expect(afterCommit).toHaveBeenCalledWith('purewriter:a1', 0);
  });

  it('refuses a text that moved on after the review', async () => {
    content = `${TEXT}又写了一句。`;
    const { status, json } = await call('POST', '/api/chronicle/draft-actions/commit', {
      articleId: 'a1',
      contentSha256: draftContentSha256(TEXT),
      baseVersion: 0,
    });
    expect(status).toBe(409);
    expect(json.code).toBe('STALE');
    expect(getWritableDb().prepare('SELECT COUNT(*) AS n FROM fragments').get()).toEqual({ n: 0 });
  });

  it('refuses a review against an older version', async () => {
    await call('POST', '/api/chronicle/draft-actions/commit', {
      articleId: 'a1',
      contentSha256: draftContentSha256(TEXT),
      baseVersion: 0,
    });
    content = `${TEXT}又写了一句。`;
    const { status, json } = await call('POST', '/api/chronicle/draft-actions/commit', {
      articleId: 'a1',
      contentSha256: draftContentSha256(content),
      baseVersion: 0,
    });
    expect(status).toBe(409);
    expect(json.code).toBe('STALE');
  });

  it('accepts pasted text when Dropbox is not set up', async () => {
    const over = { configured: () => false, readLibrary: async () => null };
    const list = await call('GET', '/api/chronicle/drafts', undefined, over);
    expect(list.json.configured).toBe(false);
    const { status, json } = await call(
      'POST',
      '/api/chronicle/draft-actions/paste-commit',
      { text: '粘贴的全文', title: '示例' },
      over,
    );
    expect(status).toBe(200);
    expect(json.documentKey).toMatch(/^paste:/);
  });

  it('treats the same text pasted twice as one document', async () => {
    const first = await call('POST', '/api/chronicle/draft-actions/paste-commit', { text: '粘贴的全文' });
    const second = await call('POST', '/api/chronicle/draft-actions/paste-commit', { text: '粘贴的全文' });
    expect(second.status).toBe(200);
    expect(second.json.documentKey).toBe(first.json.documentKey);
    expect(getWritableDb().prepare('SELECT COUNT(*) AS n FROM fragments').get()).toEqual({ n: 1 });
  });

  it('answers a body past the size limit as too long', async () => {
    const { status, json } = await call('POST', '/api/chronicle/draft-actions/paste-preview', {
      text: '字'.repeat(800_000),
    });
    expect(status).toBe(413);
    expect(json.code).toBe('TOO_LONG');
  });

  it('answers a bad document key as a bad request', async () => {
    const { status } = await call('POST', '/api/chronicle/draft-actions/paste-preview', {
      text: '全文',
      documentKey: 'nope',
    });
    expect(status).toBe(400);
  });

  it('skips and restores', async () => {
    const skip = await call('POST', '/api/chronicle/draft-actions/skip', {
      documentKey: 'purewriter:a1',
      contentSha256: draftContentSha256(TEXT),
    });
    expect(skip.status).toBe(200);
    expect((await call('GET', '/api/chronicle/drafts')).json.skipped).toHaveLength(1);
    await call('POST', '/api/chronicle/draft-actions/restore', { documentKey: 'purewriter:a1' });
    expect((await call('GET', '/api/chronicle/drafts')).json.items).toHaveLength(1);
  });

  it('keeps pasting possible when the source cannot be read', async () => {
    await call('POST', '/api/chronicle/draft-actions/paste-commit', { text: '已入库的文章', title: '示例' });
    const { status, json } = await call('GET', '/api/chronicle/drafts', undefined, {
      readLibrary: async () => {
        throw new Error('format');
      },
    });
    expect(status).toBe(200);
    expect(json.sourceUnreadable).toBe(true);
    expect(json.documents).toHaveLength(1);
  });

  it('decodes a character split across request chunks', async () => {
    const body = Buffer.from(JSON.stringify({ text: '汉字不能被切坏' }));
    const req = Object.assign(Readable.from([body.subarray(0, 12), body.subarray(12)], { objectMode: true }), {
      url: '/api/chronicle/draft-actions/paste-commit',
      method: 'POST',
    });
    const res = Object.assign(new EventEmitter(), { writeHead: () => {}, end: () => {} });
    await chronicleDraftRoute(deps()).handle('POST', req.url, req as never, res as never, {
      actorId: 'owner-session',
      recordAudit: vi.fn(),
      listener: 'public',
      loopbackToken: null,
      websiteSession: null,
    });
    const row = getWritableDb().prepare('SELECT raw_text FROM fragments').get() as { raw_text: string };
    expect(row.raw_text).toBe('汉字不能被切坏');
  });

  it('refuses a draft too long to compare', async () => {
    const { status, json } = await call('POST', '/api/chronicle/draft-actions/paste-preview', {
      text: '字'.repeat(MAX_DRAFT_CHARS + 1),
    });
    expect(status).toBe(413);
    expect(json.code).toBe('TOO_LONG');
  });

  it('treats a review the statements have moved past as out of date', async () => {
    const first = await call('POST', '/api/chronicle/draft-actions/commit', {
      articleId: 'a1',
      contentSha256: draftContentSha256(TEXT),
      baseVersion: 0,
    });
    expect(first.status).toBe(200);
    content = TEXT.replace('第二段', '第三段');
    const reviewed = (await call('GET', '/api/chronicle/drafts/item?article=a1')).json.preview;
    const fragment = (getWritableDb().prepare('SELECT id FROM fragments').get() as { id: number }).id;
    const person = Number(
      getWritableDb()
        .prepare(
          `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated) VALUES ('person','示例','示例','2026-01-01','2026-01-01')`,
        )
        .run().lastInsertRowid,
    );
    addStatements(
      [
        {
          fragment_id: fragment,
          excerpt: '第二段',
          subject_id: person,
          subject_as: '示例',
          kind: 'fact',
          content: '第二段',
          holder_id: 'unknown',
        },
      ],
      null,
      '编纂官',
    );
    const late = await call('POST', '/api/chronicle/draft-actions/commit', {
      articleId: 'a1',
      contentSha256: reviewed.contentSha256,
      baseVersion: reviewed.baseVersion,
      fingerprint: reviewed.fingerprint,
      classifications: { [reviewed.changes[0].key]: 'typo' },
    });
    expect(late.status).toBe(409);
    expect(listDraftVersions(getWritableDb(), 'purewriter:a1')).toHaveLength(1);
  });
});
