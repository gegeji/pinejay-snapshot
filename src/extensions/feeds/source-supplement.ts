import type Database from 'better-sqlite3';
import { cleanFeedSource } from './source-cleaning.js';

export async function supplementFeedSource(
  db: Database.Database,
  itemId: number,
  fetchSource: typeof fetch = fetch,
): Promise<void> {
  const row = db.prepare('SELECT id,url,title,body,body_version,part_key FROM feed_items WHERE id=?').get(itemId) as
    | {
        id: number;
        url: string | null;
        title: string;
        body: string;
        body_version: string | null;
        part_key: string | null;
      }
    | undefined;
  if (!row?.url || row.part_key || (row.body.length >= 1000 && !/\[[^\]\n]*truncated[^\]\n]*\]/i.test(row.body)))
    return;
  const version = row.body_version ?? cleanFeedSource(row.body, row.title).version;
  if (
    db
      .prepare('SELECT 1 FROM feed_article_extractions WHERE item_id=? AND source_version=? AND url=?')
      .get(itemId, version, row.url)
  )
    return;
  const response = await fetchSource(row.url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Source supplement returned HTTP ${response.status}`);
  const raw = await response.text();
  if (raw.length > 2_000_000) throw new Error('Source supplement exceeds extraction budget');
  const extracted = cleanFeedSource(raw, row.title, Number.MAX_SAFE_INTEGER);
  if (extracted.text.length <= row.body.length || extracted.text.length < 500)
    throw new Error('Source supplement did not provide substantive article text');
  db.prepare(
    'INSERT OR REPLACE INTO feed_article_extractions(item_id,source_version,url,raw_body,text,version,fetched_at) VALUES(?,?,?,?,?,?,?)',
  ).run(itemId, version, row.url, raw, extracted.text, extracted.version, new Date().toISOString());
}
