import type Database from 'better-sqlite3';

import type { WikiWebFetchResult } from '../../shared/contracts/shared/wiki-wire.js';
import { safeFetch, SafeFetchError } from '../../shared/util/safe-fetch.js';
import { contentDigest, splitHtml, splitText } from './library-split.js';
import { insertCitation, newId, WikiInputError } from './store.js';

const MAX_URL = 2000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 200 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
const UNUSED_SNAPSHOT_MS = 24 * 60 * 60_000;

export type WebFetcher = (
  url: string,
  init: { headers: Record<string, string>; timeoutMs: number },
) => Promise<Response>;

export function checkWebAddress(raw: unknown): URL {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > MAX_URL) {
    throw new WikiInputError('url-refused', `A web address of up to ${MAX_URL} characters is required`);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WikiInputError('url-refused', 'Not a web address');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WikiInputError('url-refused', 'Only http and https addresses can be fetched');
  }
  if (url.username || url.password) {
    throw new WikiInputError('url-refused', 'An address with a user name or password is not fetched');
  }
  url.hash = '';
  return url;
}

async function readCapped(res: Response): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new WikiInputError('fetch-failed', 'The page is larger than 4 MB');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function decode(bytes: Buffer, contentType: string): string {
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function capParagraphs(paragraphs: readonly string[]): { paragraphs: string[]; truncated: boolean } {
  const kept: string[] = [];
  let size = 0;
  for (const paragraph of paragraphs) {
    size += Buffer.byteLength(paragraph, 'utf8');
    if (size > MAX_SNAPSHOT_BYTES) return { paragraphs: kept, truncated: true };
    kept.push(paragraph);
  }
  return { paragraphs: kept, truncated: false };
}

export async function fetchWebSnapshot(
  db: Database.Database,
  input: { url: unknown; actor: string },
  now: Date,
  fetcher: WebFetcher = safeFetch,
): Promise<WikiWebFetchResult> {
  const url = checkWebAddress(input.url);
  let res: Response;
  try {
    res = await fetcher(url.toString(), {
      headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.8' },
      timeoutMs: FETCH_TIMEOUT_MS,
    });
  } catch (err) {
    if (err instanceof SafeFetchError) throw new WikiInputError('url-refused', 'This address is not a public web page');
    throw new WikiInputError('fetch-failed', 'The page could not be fetched');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new WikiInputError('fetch-failed', `The page answered HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  const html = /text\/html|application\/xhtml\+xml/i.test(contentType);
  if (!html && !/text\/plain/i.test(contentType)) {
    await res.body?.cancel().catch(() => undefined);
    throw new WikiInputError('fetch-failed', 'Only web pages and plain text can be cited');
  }
  const text = decode(await readCapped(res), contentType);
  const split = html ? splitHtml(text) : splitText(text);
  const { paragraphs, truncated } = capParagraphs(split.paragraphs);
  if (paragraphs.length === 0) throw new WikiInputError('fetch-failed', 'The page has no text to cite');
  const finalUrl = res.url || url.toString();
  const title = (split.title ?? '').slice(0, 200) || new URL(finalUrl).host;
  const id = newId('web');
  const fetchedAt = now.toISOString();
  db.transaction(() => {
    db.prepare(
      `DELETE FROM web_snapshots WHERE fetched_at < ? AND id NOT IN (
         SELECT json_extract(locator, '$.snapshotId') FROM citations WHERE kind = 'web' AND json_valid(locator)
           AND json_extract(locator, '$.snapshotId') IS NOT NULL)`,
    ).run(new Date(now.getTime() - UNUSED_SNAPSHOT_MS).toISOString());
    db.prepare(
      `INSERT INTO web_snapshots (id, url, final_url, title, fetched_at, digest, paragraphs, truncated, fetched_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      url.toString(),
      finalUrl,
      title,
      fetchedAt,
      contentDigest(paragraphs.join('\n\n')),
      JSON.stringify(paragraphs),
      truncated ? 1 : 0,
      input.actor,
    );
  })();
  return {
    snapshotId: id,
    url: url.toString(),
    finalUrl,
    title,
    fetchedAt,
    truncated,
    paragraphs: paragraphs.map((paragraph, n) => ({ n, text: paragraph })),
  };
}

export function citeWeb(
  db: Database.Database,
  input: { pageId: string; snapshotId: unknown; n: unknown; createdBy: string; requestId: string },
  now: Date,
): { citationId: string; number: number } {
  const row =
    typeof input.snapshotId === 'string'
      ? (db.prepare('SELECT * FROM web_snapshots WHERE id = ?').get(input.snapshotId) as
          | { id: string; url: string; final_url: string; title: string; fetched_at: string; paragraphs: string }
          | undefined)
      : undefined;
  if (!row) throw new WikiInputError('source-not-found', 'Fetch the page again; this snapshot is gone');
  const paragraphs = JSON.parse(row.paragraphs) as string[];
  const n = input.n;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= paragraphs.length) {
    throw new WikiInputError('source-not-found', `The page has ${paragraphs.length} paragraphs, no ${String(n)}`);
  }
  const quoted = paragraphs[n]!;
  return insertCitation(
    db,
    {
      pageId: input.pageId,
      kind: 'web',
      title: row.title,
      locator: {
        url: row.url,
        finalUrl: row.final_url,
        pageTitle: row.title,
        fetchedAt: row.fetched_at,
        snapshotId: row.id,
        n,
        paragraphDigest: contentDigest(quoted),
      },
      quoted,
      createdBy: input.createdBy,
      basis: { messageId: input.requestId },
    },
    now,
  );
}
