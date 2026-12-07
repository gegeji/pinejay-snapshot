import type Database from 'better-sqlite3';

import { recordFetchFailure, recordFetchSuccess } from './backoff.js';
import { defaultFetchHttp, type FetchHttpFn } from './rss-fetcher.js';
import { readFeedSource, upsertItems, type FeedItemInput } from './queries.js';

export const TRANSCRIPT_MAX_CHARS = 50_000;

const MIN_TRANSCRIPT_CHARS = 100;

export interface FollowBuildersFetchResult {
  inserted: number;
  notModified: boolean;
}

type FeedStateHttpRow = {
  last_cursor: string | null;
  last_modified: string | null;
};

type XAccountEntry = {
  name?: string;
  handle?: string;
  tweets?: Array<{
    id?: string;
    text?: string;
    createdAt?: string;
    url?: string;
  }>;
};

type PodcastEntry = {
  name?: string;
  title?: string;
  guid?: string;
  url?: string;
  publishedAt?: string;
  transcript?: string;
};

type BlogEntry = {
  name?: string;
  title?: string;
  url?: string;
  publishedAt?: string;
  content?: string;
  text?: string;
  summary?: string;
};

export async function fetchFollowBuildersSource(
  db: Database.Database,
  source_id: number,
  opts: { fetchHttp?: FetchHttpFn } = {},
): Promise<FollowBuildersFetchResult> {
  const source = readFeedSource(db, source_id);
  if (source.kind !== 'external_json') {
    throw new Error(`Unsupported external JSON feed source kind: ${source.kind}`);
  }

  const state = readHttpState(db, source_id);
  const fetchHttp = opts.fetchHttp ?? defaultFetchHttp;
  const headers: Record<string, string> = {};
  if (state.last_cursor) headers['If-None-Match'] = state.last_cursor;
  if (state.last_modified) headers['If-Modified-Since'] = state.last_modified;

  try {
    const response = await fetchHttp({ url: source.identifier, headers });
    if (response.status === 304) {
      recordFetchSuccess(db, source_id, state.last_cursor);
      return { inserted: 0, notModified: true };
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const payload = JSON.parse(response.body) as Record<string, unknown>;
    const fetchedAt = new Date().toISOString();
    const items = mapPayloadToItems(db, payload, fetchedAt);

    const inserted = upsertItems(db, source_id, items);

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

function mapPayloadToItems(
  db: Database.Database,
  payload: Record<string, unknown>,
  fetchedAt: string,
): FeedItemInput[] {
  if (Array.isArray(payload.x)) {
    return mapTweets(db, payload.x as XAccountEntry[], fetchedAt);
  }
  if (Array.isArray(payload.podcasts)) {
    return mapPodcasts(payload.podcasts as PodcastEntry[], fetchedAt);
  }
  if (Array.isArray(payload.blogs)) {
    return mapBlogs(payload.blogs as BlogEntry[], fetchedAt);
  }
  throw new Error(`Unrecognised follow-builders payload: keys=${Object.keys(payload).join(',')}`);
}

function mapTweets(db: Database.Database, accounts: XAccountEntry[], fetchedAt: string): FeedItemInput[] {
  const directHandles = new Set(
    (
      db.prepare(`SELECT identifier FROM feed_sources WHERE kind = 'x_user' AND enabled = 1`).all() as Array<{
        identifier: string;
      }>
    ).map((row) => row.identifier.replace(/^@/, '').toLowerCase()),
  );

  const items: FeedItemInput[] = [];
  for (const account of accounts) {
    const handle = (account.handle ?? '').trim();
    if (!handle || directHandles.has(handle.toLowerCase())) continue;
    for (const tweet of account.tweets ?? []) {
      if (!tweet.id || !tweet.text) continue;
      items.push({
        external_id: tweet.id,
        title: null,
        body: tweet.text,
        url: tweet.url ?? `https://x.com/${handle}/status/${tweet.id}`,
        author: account.name ? `@${handle} (${account.name})` : `@${handle}`,
        posted_at: tweet.createdAt ?? null,
        fetched_at: fetchedAt,
      });
    }
  }
  return items;
}

function mapPodcasts(episodes: PodcastEntry[], fetchedAt: string): FeedItemInput[] {
  const items: FeedItemInput[] = [];
  for (const episode of episodes) {
    const transcript = (episode.transcript ?? '').trim();
    if (!episode.guid || transcript.length < MIN_TRANSCRIPT_CHARS) continue;
    const body =
      transcript.length > TRANSCRIPT_MAX_CHARS
        ? `${transcript.slice(0, TRANSCRIPT_MAX_CHARS)}\n\n[transcript truncated at ${TRANSCRIPT_MAX_CHARS} chars]`
        : transcript;
    items.push({
      external_id: episode.guid,
      title: episode.title ?? null,
      body,
      url: episode.url ?? null,
      author: episode.name ?? null,
      posted_at: episode.publishedAt ?? null,
      fetched_at: fetchedAt,
    });
  }
  return items;
}

function mapBlogs(posts: BlogEntry[], fetchedAt: string): FeedItemInput[] {
  const items: FeedItemInput[] = [];
  for (const post of posts) {
    const body = (post.content ?? post.text ?? post.summary ?? post.title ?? '').trim();
    if (!post.url || !body) continue;
    items.push({
      external_id: post.url,
      title: post.title ?? null,
      body,
      url: post.url,
      author: post.name ?? null,
      posted_at: post.publishedAt ?? null,
      fetched_at: fetchedAt,
    });
  }
  return items;
}

function readHttpState(db: Database.Database, source_id: number): FeedStateHttpRow {
  const row = db.prepare('SELECT last_cursor, last_modified FROM feed_state WHERE source_id = ?').get(source_id) as
    FeedStateHttpRow | undefined;

  return {
    last_cursor: row?.last_cursor ?? null,
    last_modified: row?.last_modified ?? null,
  };
}
