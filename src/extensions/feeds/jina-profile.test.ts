import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeFeedDb, openFeedDb } from './db.js';
import {
  defaultFetchMarkdown,
  fetchJinaProfile,
  normalizeProfileForHash,
  type FetchMarkdownFn,
} from './jina-profile.js';
import { insertSource } from './queries.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;
let sourceId: number;

const NOW = new Date('2026-05-08T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-jina-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
  sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function stateRow(source = sourceId): Record<string, unknown> {
  return db.prepare('SELECT * FROM feed_state WHERE source_id = ?').get(source) as Record<string, unknown>;
}

function itemRows(source = sourceId): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM feed_items WHERE source_id = ? ORDER BY id ASC').all(source) as Array<
    Record<string, unknown>
  >;
}

describe('fetchJinaProfile', () => {
  it('first fetch stores hash; second fetch with normalized-identical content skips', async () => {
    const fetchMarkdown = vi
      .fn<FetchMarkdownFn>()
      .mockResolvedValueOnce({ ok: true, body: 'profile content v1' })
      .mockResolvedValueOnce({ ok: true, body: 'profile content v1 567 followers' });

    const r1 = await fetchJinaProfile(db, sourceId, { fetchMarkdown });
    const r2 = await fetchJinaProfile(db, sourceId, { fetchMarkdown });

    expect(r1.changed).toBe(true);
    expect(r2).toEqual({ changed: false, hash: r1.hash });
    expect(stateRow()).toMatchObject({
      jina_profile_hash: r1.hash,
      last_fetch_status: 'ok',
      last_fetch_error: null,
      consecutive_fails: 0,
      next_fetch_at: null,
    });
    expect(itemRows()).toHaveLength(1);
  });

  it('changed content inserts one new profile snapshot item and updates hash', async () => {
    const fetchMarkdown = vi
      .fn<FetchMarkdownFn>()
      .mockResolvedValueOnce({ ok: true, body: 'profile content v1' })
      .mockResolvedValueOnce({ ok: true, body: 'profile content v2' });

    const r1 = await fetchJinaProfile(db, sourceId, { fetchMarkdown });
    const r2 = await fetchJinaProfile(db, sourceId, { fetchMarkdown });

    expect(r2.changed).toBe(true);
    expect(r2.hash).not.toBe(r1.hash);
    expect(stateRow()).toMatchObject({
      jina_profile_hash: r2.hash,
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
    expect(itemRows()).toEqual([
      expect.objectContaining({
        external_id: r1.hash,
        title: 'karpathy profile snapshot',
        body: 'profile content v1',
        url: 'https://x.com/karpathy',
        fetched_at: NOW.toISOString(),
      }),
      expect.objectContaining({
        external_id: r2.hash,
        title: 'karpathy profile snapshot',
        body: 'profile content v2',
        url: 'https://x.com/karpathy',
        fetched_at: NOW.toISOString(),
      }),
    ]);
  });

  it('fetch not-ok records retry failure and does not insert item', async () => {
    const fetchMarkdown = vi.fn<FetchMarkdownFn>().mockResolvedValueOnce({ ok: false, body: 'rate limited' });

    await expect(fetchJinaProfile(db, sourceId, { fetchMarkdown })).rejects.toThrow(
      'Jina returned not-ok for https://r.jina.ai/https://x.com/karpathy',
    );

    expect(stateRow()).toBeUndefined();
    expect(itemRows()).toHaveLength(0);
  });

  it('leading @ is stripped for the Jina URL', async () => {
    const fetchMarkdown = vi.fn<FetchMarkdownFn>().mockResolvedValueOnce({ ok: true, body: 'profile content' });

    await fetchJinaProfile(db, sourceId, { fetchMarkdown });

    expect(fetchMarkdown).toHaveBeenCalledWith('https://r.jina.ai/https://x.com/karpathy');
  });

  it('updates the profile hash without clearing timeline retry state', async () => {
    db.prepare(
      `
        INSERT INTO feed_state (
          source_id,
          last_cursor,
          last_modified,
          last_fetch_at,
          last_fetch_status,
          last_fetch_error,
          consecutive_fails,
          next_fetch_at
        )
        VALUES (?, 'cursor-1', 'modified-1', ?, 'retry', 'timeline rate limited', 2, ?)
      `,
    ).run(sourceId, '2026-05-08T11:00:00.000Z', '2026-05-08T12:30:00.000Z');
    const fetchMarkdown = vi.fn<FetchMarkdownFn>().mockResolvedValueOnce({ ok: true, body: 'profile content' });

    const result = await fetchJinaProfile(db, sourceId, { fetchMarkdown });

    expect(result.changed).toBe(true);
    expect(stateRow()).toMatchObject({
      jina_profile_hash: result.hash,
      last_cursor: 'cursor-1',
      last_modified: 'modified-1',
      last_fetch_at: NOW.toISOString(),
      last_fetch_status: 'retry',
      last_fetch_error: 'timeline rate limited',
      consecutive_fails: 2,
      next_fetch_at: '2026-05-08T12:30:00.000Z',
    });
  });

  it('does not record Jina fetch failures into shared timeline backoff state', async () => {
    db.prepare(
      `
        INSERT INTO feed_state (
          source_id,
          last_cursor,
          last_fetch_status,
          last_fetch_error,
          consecutive_fails,
          next_fetch_at
        )
        VALUES (?, 'cursor-1', 'retry', 'timeline rate limited', 2, ?)
      `,
    ).run(sourceId, '2026-05-08T12:30:00.000Z');
    const fetchMarkdown = vi.fn<FetchMarkdownFn>().mockRejectedValueOnce(new Error('Jina timeout'));

    await expect(fetchJinaProfile(db, sourceId, { fetchMarkdown })).rejects.toThrow('Jina timeout');

    expect(stateRow()).toMatchObject({
      last_cursor: 'cursor-1',
      last_fetch_status: 'retry',
      last_fetch_error: 'timeline rate limited',
      consecutive_fails: 2,
      next_fetch_at: '2026-05-08T12:30:00.000Z',
    });
  });

  it('throws the original missing-source error without trying to write feed_state', async () => {
    const fetchMarkdown = vi.fn<FetchMarkdownFn>();

    await expect(fetchJinaProfile(db, sourceId + 1000, { fetchMarkdown })).rejects.toThrow(
      `Feed source not found: ${sourceId + 1000}`,
    );

    expect(fetchMarkdown).not.toHaveBeenCalled();
  });
});

describe('normalizeProfileForHash', () => {
  it('strips engagement metrics and timestamps', () => {
    const a = normalizeProfileForHash('Alice 432 followers, 88 following, 19 posts, 12 hours ago, 2026-01-01T00:00Z');
    const b = normalizeProfileForHash('Alice 999 followers, 2 following, 1 post, 1 day ago');

    expect(a).toBe(b);
    expect(a).toBe('Alice');
  });
});

describe('defaultFetchMarkdown', () => {
  it('requests Jina markdown without using cached content', async () => {
    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('profile markdown'),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(defaultFetchMarkdown('https://r.jina.ai/https://x.com/karpathy')).resolves.toEqual({
      ok: true,
      body: 'profile markdown',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://r.jina.ai/https://x.com/karpathy',
      expect.objectContaining({
        headers: {
          Accept: 'text/markdown',
          'X-No-Cache': 'true',
        },
        signal: expect.any(AbortSignal),
      }),
    );
  });
});
