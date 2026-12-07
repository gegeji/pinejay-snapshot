import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeFeedDb, openFeedDb } from './db.js';
import { insertSource } from './queries.js';
import { fetchRssSource, type FetchHttpFn } from './rss-fetcher.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;

const NOW = new Date('2026-05-08T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-rss-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function stateRow(sourceId: number): Record<string, unknown> {
  return db.prepare('SELECT * FROM feed_state WHERE source_id = ?').get(sourceId) as Record<string, unknown>;
}

function itemRows(sourceId: number): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM feed_items WHERE source_id = ? ORDER BY external_id ASC').all(sourceId) as Array<
    Record<string, unknown>
  >;
}

describe('fetchRssSource', () => {
  it('parses Atom feed and inserts entries via GUID/id', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/atom.xml' });
    const xml = `<?xml version="1.0"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <id>tag:example.test,2026:one</id>
          <title>One</title>
          <content>body1</content>
          <link href="https://example.test/one" />
          <author><name>Alice</name></author>
          <published>2026-05-08T00:00:00.000Z</published>
        </entry>
        <entry>
          <id>tag:example.test,2026:two</id>
          <title>Two</title>
          <summary>body2</summary>
          <link href="https://example.test/two" />
          <updated>2026-05-08T01:00:00.000Z</updated>
        </entry>
      </feed>`;
    const fetchHttp = vi.fn<FetchHttpFn>().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: xml,
      etag: 'W/"abc"',
      lastModified: 'Fri, 08 May 2026 12:00:00 GMT',
    });

    const result = await fetchRssSource(db, sourceId, { fetchHttp });

    expect(result).toEqual({ inserted: 2, notModified: false });
    expect(fetchHttp).toHaveBeenCalledWith({ url: 'https://example.test/atom.xml', headers: {} });
    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'W/"abc"',
      last_modified: 'Fri, 08 May 2026 12:00:00 GMT',
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'tag:example.test,2026:one',
        title: 'One',
        body: 'body1',
        url: 'https://example.test/one',
        author: 'Alice',
        posted_at: '2026-05-08T00:00:00.000Z',
        fetched_at: NOW.toISOString(),
      }),
      expect.objectContaining({
        external_id: 'tag:example.test,2026:two',
        title: 'Two',
        body: 'body2',
        url: 'https://example.test/two',
        posted_at: '2026-05-08T01:00:00.000Z',
        fetched_at: NOW.toISOString(),
      }),
    ]);
  });

  it('sends conditional ETag and Last-Modified headers on 304 without inserting duplicates', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/atom.xml' });
    const fetchHttp = vi
      .fn<FetchHttpFn>()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: `
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry><id>tag:one</id><title>One</title><content>body1</content></entry>
          </feed>
        `,
        etag: 'W/"etag-a"',
        lastModified: 'Fri, 08 May 2026 12:00:00 GMT',
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 304,
        body: '',
        etag: undefined,
        lastModified: undefined,
      });

    await fetchRssSource(db, sourceId, { fetchHttp });
    const result = await fetchRssSource(db, sourceId, { fetchHttp });

    expect(result).toEqual({ inserted: 0, notModified: true });
    expect(fetchHttp.mock.calls[1]?.[0]).toEqual({
      url: 'https://example.test/atom.xml',
      headers: {
        'If-None-Match': 'W/"etag-a"',
        'If-Modified-Since': 'Fri, 08 May 2026 12:00:00 GMT',
      },
    });
    expect(itemRows(sourceId)).toHaveLength(1);
    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'W/"etag-a"',
      last_modified: 'Fri, 08 May 2026 12:00:00 GMT',
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('parses RSS items using guid with link fallback fields', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/rss.xml' });
    const fetchHttp = vi.fn<FetchHttpFn>().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `
        <rss version="2.0">
          <channel>
            <item>
              <guid>guid-1</guid>
              <title><![CDATA[RSS One]]></title>
              <description><![CDATA[body <b>one</b>]]></description>
              <link>https://example.test/rss-one</link>
              <author>writer@example.test</author>
              <pubDate>Fri, 08 May 2026 00:00:00 GMT</pubDate>
            </item>
          </channel>
        </rss>
      `,
      etag: undefined,
      lastModified: undefined,
    });

    const result = await fetchRssSource(db, sourceId, { fetchHttp });

    expect(result).toEqual({ inserted: 1, notModified: false });
    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'guid-1',
        title: 'RSS One',
        body: 'body one',
        url: 'https://example.test/rss-one',
        author: 'writer@example.test',
        posted_at: 'Fri, 08 May 2026 00:00:00 GMT',
      }),
    ]);
    const raw = db.prepare('SELECT raw_body FROM feed_source_documents WHERE item_id=?').get(itemRows(sourceId)[0].id);
    expect(raw).toEqual({ raw_body: 'body <b>one</b>' });
  });

  it('prefers Atom alternate links over feed-self links', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/atom.xml' });
    const fetchHttp = vi.fn<FetchHttpFn>().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>tag:one</id>
            <title>One</title>
            <content>body1</content>
            <link rel="self" href="https://example.test/feed-entry.xml" />
            <link rel="alternate" href="https://example.test/articles/one" />
          </entry>
        </feed>
      `,
    });

    await fetchRssSource(db, sourceId, { fetchHttp });

    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'tag:one',
        url: 'https://example.test/articles/one',
      }),
    ]);
  });

  it('prefers RSS full content and decodes numeric entities', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/rss.xml' });
    const fetchHttp = vi.fn<FetchHttpFn>().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `
        <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
          <channel>
            <item>
              <guid>guid-1</guid>
              <title>It&#8217;s &#x201C;quoted&#x201D;</title>
              <description>short summary</description>
              <content:encoded><![CDATA[full article body&#160;with detail]]></content:encoded>
              <link>https://example.test/rss-one</link>
            </item>
          </channel>
        </rss>
      `,
    });

    await fetchRssSource(db, sourceId, { fetchHttp });

    expect(itemRows(sourceId)).toEqual([
      expect.objectContaining({
        external_id: 'guid-1',
        title: 'It\u2019s \u201Cquoted\u201D',
        body: 'full article body with detail',
      }),
    ]);
    const raw = db.prepare('SELECT raw_body FROM feed_source_documents WHERE item_id=?').get(itemRows(sourceId)[0].id);
    expect(raw).toEqual({ raw_body: 'full article body\u00A0with detail' });
  });

  it('preserves validators when a 200 response omits ETag and Last-Modified', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/atom.xml' });
    const fetchHttp = vi
      .fn<FetchHttpFn>()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: `
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry><id>tag:one</id><title>One</title><content>body1</content></entry>
          </feed>
        `,
        etag: 'W/"etag-a"',
        lastModified: 'Fri, 08 May 2026 12:00:00 GMT',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: `
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry><id>tag:two</id><title>Two</title><content>body2</content></entry>
          </feed>
        `,
        etag: undefined,
        lastModified: undefined,
      });

    await fetchRssSource(db, sourceId, { fetchHttp });
    await fetchRssSource(db, sourceId, { fetchHttp });

    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'W/"etag-a"',
      last_modified: 'Fri, 08 May 2026 12:00:00 GMT',
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('records HTTP failures without clearing validators', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/atom.xml' });
    const fetchHttp = vi
      .fn<FetchHttpFn>()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: `
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry><id>tag:one</id><title>One</title><content>body1</content></entry>
          </feed>
        `,
        etag: 'W/"etag-a"',
        lastModified: 'Fri, 08 May 2026 12:00:00 GMT',
      })
      .mockResolvedValueOnce({ ok: false, status: 500, body: 'server error' });

    await fetchRssSource(db, sourceId, { fetchHttp });
    await expect(fetchRssSource(db, sourceId, { fetchHttp })).rejects.toThrow('HTTP 500');

    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'W/"etag-a"',
      last_modified: 'Fri, 08 May 2026 12:00:00 GMT',
      last_fetch_status: 'retry',
      last_fetch_error: 'HTTP 500',
      consecutive_fails: 1,
      next_fetch_at: new Date(NOW.getTime() + 12 * 60_000).toISOString(),
    });
  });

  it('records network failures without clearing validators', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/atom.xml' });
    const fetchHttp = vi
      .fn<FetchHttpFn>()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: `
          <feed xmlns="http://www.w3.org/2005/Atom">
            <entry><id>tag:one</id><title>One</title><content>body1</content></entry>
          </feed>
        `,
        etag: 'W/"etag-a"',
        lastModified: 'Fri, 08 May 2026 12:00:00 GMT',
      })
      .mockRejectedValueOnce(new Error('network down'));

    await fetchRssSource(db, sourceId, { fetchHttp });
    await expect(fetchRssSource(db, sourceId, { fetchHttp })).rejects.toThrow('network down');

    expect(stateRow(sourceId)).toMatchObject({
      last_cursor: 'W/"etag-a"',
      last_modified: 'Fri, 08 May 2026 12:00:00 GMT',
      last_fetch_status: 'retry',
      last_fetch_error: 'network down',
      consecutive_fails: 1,
      next_fetch_at: new Date(NOW.getTime() + 12 * 60_000).toISOString(),
    });
  });

  it('rejects HTTP 200 responses that are not RSS or Atom and records as failure', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'http://rss.jintiankansha.me/limited' });
    const fetchHttp = vi.fn<FetchHttpFn>().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: '频次耗尽',
    });

    await expect(fetchRssSource(db, sourceId, { fetchHttp })).rejects.toThrow(/Non-feed response/);

    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'retry',
      consecutive_fails: 1,
    });
    expect(itemRows(sourceId)).toHaveLength(0);
  });

  it('accepts an empty but well-formed RSS channel without items', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/empty.xml' });
    const fetchHttp = vi.fn<FetchHttpFn>().mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: `<?xml version="1.0"?>
        <rss version="2.0">
          <channel>
            <title>Empty Channel</title>
            <description>No items today</description>
          </channel>
        </rss>`,
    });

    const result = await fetchRssSource(db, sourceId, { fetchHttp });

    expect(result).toEqual({ inserted: 0, notModified: false });
    expect(stateRow(sourceId)).toMatchObject({
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('rejects missing and non-rss sources before fetch/backoff state changes', async () => {
    const fetchHttp = vi.fn<FetchHttpFn>();
    const xSourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });

    await expect(fetchRssSource(db, xSourceId, { fetchHttp })).rejects.toThrow(
      'Unsupported RSS feed source kind: x_user',
    );
    await expect(fetchRssSource(db, xSourceId + 1000, { fetchHttp })).rejects.toThrow(
      `Feed source not found: ${xSourceId + 1000}`,
    );

    expect(fetchHttp).not.toHaveBeenCalled();
    expect(stateRow(xSourceId)).toBeUndefined();
  });
});
