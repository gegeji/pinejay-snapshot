import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fetchFollowBuildersSource, TRANSCRIPT_MAX_CHARS } from './follow-builders-fetcher.js';
import { applyMigrations } from './migrations/index.js';
import { insertSource } from './queries.js';
import type { FetchHttpFn } from './rss-fetcher.js';

let db: Database.Database;
let sourceId: number;

function httpOk(payload: unknown, etag?: string): FetchHttpFn {
  return async () => ({ ok: true, status: 200, body: JSON.stringify(payload), etag });
}

function itemRows() {
  return db
    .prepare('SELECT external_id, title, body, url, author, posted_at, status FROM feed_items ORDER BY external_id')
    .all() as Array<{
    external_id: string;
    title: string | null;
    body: string;
    url: string | null;
    author: string | null;
    posted_at: string | null;
    status: string;
  }>;
}

beforeEach(() => {
  db = new Database(':memory:');
  applyMigrations(db);
  sourceId = insertSource(db, {
    kind: 'external_json',
    identifier: 'https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/feed-x.json',
    display_name: 'Follow Builders · X',
    category: 'ai',
  });
});

afterEach(() => {
  db.close();
});

describe('fetchFollowBuildersSource — feed-x.json', () => {
  const xPayload = {
    generatedAt: '2026-07-13T07:25:45.249Z',
    lookbackHours: 24,
    x: [
      {
        name: 'Swyx',
        handle: 'swyx',
        tweets: [
          {
            id: '111',
            text: 'harness engineering is eating the world',
            createdAt: '2026-07-12T16:37:00.000Z',
            url: 'https://x.com/swyx/status/111',
          },
          { id: '112', text: 'second tweet', createdAt: '2026-07-12T17:00:00.000Z' },
        ],
      },
      {
        name: 'Andrej Karpathy',
        handle: 'karpathy',
        tweets: [{ id: '211', text: 'should be skipped', createdAt: '2026-07-12T10:00:00.000Z' }],
      },
    ],
  };

  it('maps tweets to pending feed items with author/url/posted_at', async () => {
    const result = await fetchFollowBuildersSource(db, sourceId, { fetchHttp: httpOk(xPayload) });

    expect(result).toEqual({ inserted: 3, notModified: false });
    const rows = itemRows();
    expect(rows.map((r) => r.external_id)).toEqual(['111', '112', '211']);
    expect(rows[0]).toMatchObject({
      body: 'harness engineering is eating the world',
      author: '@swyx (Swyx)',
      url: 'https://x.com/swyx/status/111',
      posted_at: '2026-07-12T16:37:00.000Z',
      status: 'pending',
    });
    expect(rows[1].url).toBe('https://x.com/swyx/status/112');
  });

  it('skips accounts already fetched directly as enabled x_user sources (spec D3 dedup)', async () => {
    insertSource(db, { kind: 'x_user', identifier: '@karpathy', display_name: 'Andrej Karpathy', category: 'ai' });

    await fetchFollowBuildersSource(db, sourceId, { fetchHttp: httpOk(xPayload) });

    const authors = itemRows().map((r) => r.author);
    expect(authors).toEqual(['@swyx (Swyx)', '@swyx (Swyx)']);
  });

  it('re-ingests the karpathy overlap when the direct x_user source is disabled', async () => {
    insertSource(db, {
      kind: 'x_user',
      identifier: '@karpathy',
      display_name: 'Andrej Karpathy',
      category: 'ai',
      enabled: false,
    });

    const result = await fetchFollowBuildersSource(db, sourceId, { fetchHttp: httpOk(xPayload) });
    expect(result.inserted).toBe(3);
  });

  it('returns notModified on 304 and records success without touching items', async () => {
    await fetchFollowBuildersSource(db, sourceId, { fetchHttp: httpOk(xPayload, '"etag-1"') });
    const second = await fetchFollowBuildersSource(db, sourceId, {
      fetchHttp: async ({ headers }) => {
        expect(headers['If-None-Match']).toBe('"etag-1"');
        return { ok: true, status: 304, body: '' };
      },
    });

    expect(second).toEqual({ inserted: 0, notModified: true });
    expect(itemRows()).toHaveLength(3);
    const state = db
      .prepare('SELECT last_fetch_status, consecutive_fails FROM feed_state WHERE source_id = ?')
      .get(sourceId) as { last_fetch_status: string; consecutive_fails: number };
    expect(state).toEqual({ last_fetch_status: 'ok', consecutive_fails: 0 });
  });

  it('records a fetch failure and rethrows on malformed JSON', async () => {
    await expect(
      fetchFollowBuildersSource(db, sourceId, {
        fetchHttp: async () => ({ ok: true, status: 200, body: 'rate limited, not json' }),
      }),
    ).rejects.toThrow();

    const state = db.prepare('SELECT last_fetch_status FROM feed_state WHERE source_id = ?').get(sourceId) as {
      last_fetch_status: string;
    };
    expect(state.last_fetch_status).toBe('retry');
  });
});

describe('fetchFollowBuildersSource — feed-podcasts.json', () => {
  it('maps episodes, skips empty transcripts, truncates oversized ones', async () => {
    const longTranscript = 'a'.repeat(TRANSCRIPT_MAX_CHARS + 500);
    const payload = {
      generatedAt: '2026-07-13T07:25:49.998Z',
      podcasts: [
        {
          source: 'podcast',
          name: 'No Priors',
          title: 'Nuclear Abundance',
          guid: 'guid-1',
          url: 'https://www.youtube.com/watch?v=abc',
          publishedAt: '2026-07-02T15:00:00.000Z',
          transcript: longTranscript,
        },
        { name: 'Latent Space', title: 'Captions off', guid: 'guid-2', transcript: 'too short' },
      ],
    };

    const result = await fetchFollowBuildersSource(db, sourceId, { fetchHttp: httpOk(payload) });

    expect(result.inserted).toBe(1);
    const [row] = itemRows();
    expect(row).toMatchObject({ external_id: 'guid-1', title: 'Nuclear Abundance', author: 'No Priors' });
    expect(row.body.length).toBeLessThan(longTranscript.length);
    expect(row.body).toContain(`[transcript truncated at ${TRANSCRIPT_MAX_CHARS} chars]`);
  });
});

describe('fetchFollowBuildersSource — feed-blogs.json', () => {
  it('maps blog posts and tolerates an empty window', async () => {
    const empty = await fetchFollowBuildersSource(db, sourceId, {
      fetchHttp: httpOk({ generatedAt: 'x', blogs: [] }),
    });
    expect(empty.inserted).toBe(0);

    const result = await fetchFollowBuildersSource(db, sourceId, {
      fetchHttp: httpOk({
        blogs: [
          {
            name: 'Anthropic Engineering',
            title: 'Building harnesses',
            url: 'https://www.anthropic.com/engineering/building-harnesses',
            publishedAt: '2026-07-12T00:00:00.000Z',
            content: 'Full article body.',
          },
        ],
      }),
    });

    expect(result.inserted).toBe(1);
    expect(itemRows()[0]).toMatchObject({
      external_id: 'https://www.anthropic.com/engineering/building-harnesses',
      title: 'Building harnesses',
      body: 'Full article body.',
      author: 'Anthropic Engineering',
    });
  });

  it('rejects a payload with none of the known top-level keys', async () => {
    await expect(
      fetchFollowBuildersSource(db, sourceId, { fetchHttp: httpOk({ generatedAt: 'x', stats: {} }) }),
    ).rejects.toThrow(/Unrecognised follow-builders payload/);
  });
});
