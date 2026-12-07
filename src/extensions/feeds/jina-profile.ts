import { createHash } from 'node:crypto';

import type Database from 'better-sqlite3';

import { readFeedSource, upsertItems } from './queries.js';

const JINA_BASE = 'https://r.jina.ai/';
const FETCH_TIMEOUT_MS = 30_000;

export type FetchMarkdownResult = {
  ok: boolean;
  body: string;
};

export type FetchMarkdownFn = (url: string) => Promise<FetchMarkdownResult>;

export type JinaProfileResult = {
  changed: boolean;
  hash: string;
};

export type JinaProfileOptions = {
  fetchMarkdown?: FetchMarkdownFn;
};

type FeedStateProfileRow = {
  jina_profile_hash: string | null;
};

export function normalizeProfileForHash(markdown: string): string {
  return markdown
    .replace(
      /[\d,]+\.?\d*[KkMm]?\s*(followers?|following|posts?|likes?|replies|reposts?|retweets?|views?|impressions?)/gi,
      '',
    )
    .replace(/\b\d+[hHmMsS]\b/g, '')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '')
    .replace(/\d+\s*(hours?|minutes?|days?|weeks?|months?|years?)\s+ago/gi, '')
    .replace(/[,\u2022·]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export const defaultFetchMarkdown: FetchMarkdownFn = async (url) => {
  const res = await fetch(url, {
    headers: { Accept: 'text/markdown', 'X-No-Cache': 'true' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  return { ok: res.ok, body: await res.text() };
};

export async function fetchJinaProfile(
  db: Database.Database,
  source_id: number,
  opts: JinaProfileOptions = {},
): Promise<JinaProfileResult> {
  const fetchMarkdown = opts.fetchMarkdown ?? defaultFetchMarkdown;
  const source = readFeedSource(db, source_id);

  if (source.kind !== 'x_user') {
    throw new Error(`Unsupported Jina profile feed source kind: ${source.kind}`);
  }

  const username = normalizeUsername(source.identifier);
  const xUrl = `https://x.com/${encodeURIComponent(username)}`;
  const jinaUrl = `${JINA_BASE}${xUrl}`;
  const result = await fetchMarkdown(jinaUrl);
  if (!result.ok) {
    throw new Error(`Jina returned not-ok for ${jinaUrl}`);
  }

  const hash = hashProfileMarkdown(result.body);
  if (readProfileHash(db, source_id) === hash) {
    recordProfileFetchSuccess(db, source_id, hash);
    return { changed: false, hash };
  }

  upsertItems(db, source_id, [
    {
      external_id: hash,
      body: result.body,
      title: `${username} profile snapshot`,
      url: xUrl,
      fetched_at: new Date().toISOString(),
    },
  ]);
  recordProfileFetchSuccess(db, source_id, hash);

  return { changed: true, hash };
}

function normalizeUsername(identifier: string): string {
  const username = identifier.trim().replace(/^@+/, '');
  if (!username) {
    throw new Error('X user source identifier is empty');
  }
  return username;
}

function hashProfileMarkdown(markdown: string): string {
  return createHash('sha256').update(normalizeProfileForHash(markdown)).digest('hex').slice(0, 32);
}

function readProfileHash(db: Database.Database, source_id: number): string | null {
  const row = db.prepare('SELECT jina_profile_hash FROM feed_state WHERE source_id = ?').get(source_id) as
    FeedStateProfileRow | undefined;

  return row?.jina_profile_hash ?? null;
}

function recordProfileFetchSuccess(db: Database.Database, source_id: number, hash: string): void {
  const now = new Date().toISOString();

  db.prepare(
    `
      INSERT INTO feed_state (
        source_id,
        jina_profile_hash,
        last_fetch_at,
        last_fetch_status,
        last_fetch_error,
        consecutive_fails,
        next_fetch_at
      )
      VALUES (?, ?, ?, 'ok', NULL, 0, NULL)
      ON CONFLICT(source_id) DO UPDATE SET
        jina_profile_hash = excluded.jina_profile_hash,
        last_fetch_at = excluded.last_fetch_at
    `,
  ).run(source_id, hash, now);
}
