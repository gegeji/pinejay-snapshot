import type Database from 'better-sqlite3';

import { safeFetch } from '../../shared/util/safe-fetch.js';
import { recordFetchFailure, recordFetchSuccess } from './backoff.js';
import { atomLinkHref, extractBlocks, firstBlock, tagText } from './feed-xml.js';
import { readFeedSource, upsertItems } from './queries.js';

export interface FetchHttpResult {
  ok: boolean;
  status: number;
  body: string;
  etag?: string;
  lastModified?: string;
}

export type FetchHttpFn = (req: { url: string; headers: Record<string, string> }) => Promise<FetchHttpResult>;

const MAX_FEED_BODY_BYTES = 8 * 1024 * 1024;

export const defaultFetchHttp: FetchHttpFn = async ({ url, headers }) => {
  const response = await safeFetch(url, {
    headers,
    timeoutMs: 15_000,
  });

  return {
    ok: response.ok,
    status: response.status,
    body: response.status === 304 ? '' : await readBoundedText(response, MAX_FEED_BODY_BYTES),
    etag: response.headers.get('etag') ?? undefined,
    lastModified: response.headers.get('last-modified') ?? undefined,
  };
};

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`feed body too large: ${declared} bytes > ${maxBytes}`);
  }
  const body = response.body;
  if (!body) return '';
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`feed body too large: exceeded ${maxBytes} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}

export interface RssFetchOptions {
  fetchHttp?: FetchHttpFn;
}

export interface RssFetchResult {
  inserted: number;
  notModified: boolean;
}

type FeedStateHttpRow = {
  last_cursor: string | null;
  last_modified: string | null;
};

type ParsedFeedEntry = {
  external_id: string;
  title: string | null;
  body: string;
  url: string | null;
  author: string | null;
  posted_at: string | null;
};

export async function fetchRssSource(
  db: Database.Database,
  source_id: number,
  opts: RssFetchOptions = {},
): Promise<RssFetchResult> {
  const source = readFeedSource(db, source_id);
  if (source.kind !== 'rss') {
    throw new Error(`Unsupported RSS feed source kind: ${source.kind}`);
  }

  const state = readHttpState(db, source_id);
  const fetchHttp = opts.fetchHttp ?? defaultFetchHttp;
  const headers = conditionalHeaders(state);

  try {
    const response = await fetchHttp({ url: source.identifier, headers });
    if (response.status === 304) {
      recordFetchSuccess(db, source_id, state.last_cursor);
      return { inserted: 0, notModified: true };
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    if (!looksLikeFeed(response.body)) {
      const snippet = response.body.replace(/\s+/g, ' ').trim().slice(0, 80);
      throw new Error(`Non-feed response: status=${response.status} bytes=${response.body.length} body="${snippet}"`);
    }

    const fetchedAt = new Date().toISOString();
    const inserted = upsertItems(
      db,
      source_id,
      parseFeed(response.body).map((entry) => ({
        external_id: entry.external_id,
        title: entry.title,
        body: entry.body,
        url: entry.url,
        author: entry.author,
        posted_at: entry.posted_at,
        fetched_at: fetchedAt,
      })),
    );

    recordFetchSuccess(db, source_id, response.etag ?? state.last_cursor);
    if (response.lastModified) {
      db.prepare('UPDATE feed_state SET last_modified = ? WHERE source_id = ?').run(response.lastModified, source_id);
    }

    return { inserted, notModified: false };
  } catch (error) {
    recordFetchFailure(db, source_id, error);
    throw error;
  }
}

function readHttpState(db: Database.Database, source_id: number): FeedStateHttpRow {
  const row = db.prepare('SELECT last_cursor, last_modified FROM feed_state WHERE source_id = ?').get(source_id) as
    FeedStateHttpRow | undefined;

  return {
    last_cursor: row?.last_cursor ?? null,
    last_modified: row?.last_modified ?? null,
  };
}

function conditionalHeaders(state: FeedStateHttpRow): Record<string, string> {
  const headers: Record<string, string> = {};
  if (state.last_cursor) headers['If-None-Match'] = state.last_cursor;
  if (state.last_modified) headers['If-Modified-Since'] = state.last_modified;
  return headers;
}

function looksLikeFeed(body: string): boolean {
  return /<(?:[A-Za-z_][\w.-]*:)?(?:rss|feed|channel|item|entry)\b/i.test(body);
}

function parseFeed(xml: string): ParsedFeedEntry[] {
  const atomEntries = extractBlocks(xml, 'entry').map(parseAtomEntry);
  const rssItems = extractBlocks(xml, 'item').map(parseRssItem);
  return [...atomEntries, ...rssItems].filter((entry): entry is ParsedFeedEntry => entry !== null);
}

function parseAtomEntry(block: string): ParsedFeedEntry | null {
  const id = tagText(block, 'id') ?? atomLinkHref(block);
  if (!id) return null;

  return {
    external_id: id,
    title: tagText(block, 'title'),
    body: tagText(block, 'content') ?? tagText(block, 'summary') ?? tagText(block, 'title') ?? '',
    url: atomLinkHref(block),
    author: tagText(firstBlock(block, 'author') ?? '', 'name') ?? tagText(block, 'author'),
    posted_at: tagText(block, 'published') ?? tagText(block, 'updated'),
  };
}

function parseRssItem(block: string): ParsedFeedEntry | null {
  const link = tagText(block, 'link');
  const id = tagText(block, 'guid') ?? link;
  if (!id) return null;

  return {
    external_id: id,
    title: tagText(block, 'title'),
    body: tagText(block, 'content:encoded') ?? tagText(block, 'description') ?? tagText(block, 'title') ?? '',
    url: link,
    author: tagText(block, 'author') ?? tagText(block, 'dc:creator'),
    posted_at: tagText(block, 'pubDate') ?? tagText(block, 'published') ?? tagText(block, 'updated'),
  };
}
