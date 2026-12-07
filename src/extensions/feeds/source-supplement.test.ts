import Database from 'better-sqlite3';
import { describe, it, expect, vi } from 'vitest';
import { applyMigrations } from './migrations/index.js';
import { insertSource, upsertItems } from './queries.js';
import { supplementFeedSource } from './source-supplement.js';
import { readFeedItemText } from './briefing-lookup.js';
describe('candidate supplement cache', () => {
  it('cleans once and keeps all body pages without fetching again', async () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const source = insertSource(db, { kind: 'rss', identifier: 'short-source' });
    upsertItems(db, source, [
      {
        external_id: 'a',
        title: 'Article',
        url: 'https://example.org/article',
        body: 'Short excerpt',
        fetched_at: new Date().toISOString(),
      },
    ]);
    const id = (db.prepare('SELECT id FROM feed_items').get() as { id: number }).id;
    const fetcher = vi.fn(
      async () =>
        new Response(`<style>${'.css{}'.repeat(10000)}</style><article>${'Source evidence. '.repeat(1400)}</article>`),
    );
    await supplementFeedSource(db, id, fetcher as typeof fetch);
    await supplementFeedSource(db, id, fetcher as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const first = readFeedItemText(db, id)!;
    expect(first.text).not.toContain('.css');
    expect(first.next_offset).not.toBeNull();
    expect(readFeedItemText(db, id, first.next_offset!)!.text).toContain('Source evidence');
    db.close();
  });
});
