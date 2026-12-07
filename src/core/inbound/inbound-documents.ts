import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

import type { InboundDocument } from '../../shared/contracts/host-hooks.js';
import { openInboundDb } from '../session/session-manager.js';
import type { PrefetchedContent } from '../../shared/types.js';

export function urlHash(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}

export function writePrefetched(db: Database.Database, items: PrefetchedContent[]): void {
  if (items.length === 0) return;

  db.exec(`
    CREATE TABLE IF NOT EXISTS prefetched_content (
      url_hash      TEXT PRIMARY KEY,
      url           TEXT NOT NULL,
      title         TEXT,
      content_text  TEXT NOT NULL,
      source        TEXT NOT NULL,
      fetched_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prefetched_content_fetched_at
      ON prefetched_content(fetched_at);
  `);

  const stmt = db.prepare(
    `INSERT OR REPLACE INTO prefetched_content
       (url_hash, url, title, content_text, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  const tx = db.transaction((rows: PrefetchedContent[]) => {
    for (const item of rows) {
      stmt.run(urlHash(item.url), item.url, item.title ?? null, item.content, item.source, now);
    }
  });
  tx(items);
}

export function prunePrefetchedExpired(db: Database.Database): number {
  const cutoff = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  const res = db.prepare(`DELETE FROM prefetched_content WHERE fetched_at < ?`).run(cutoff);
  return res.changes;
}

export function storeInboundDocuments(
  agentGroupId: string,
  sessionId: string,
  documents: readonly InboundDocument[],
): void {
  if (documents.length === 0) return;
  const db = openInboundDb(agentGroupId, sessionId);
  try {
    writePrefetched(db, [...documents]);
    prunePrefetchedExpired(db);
  } finally {
    db.close();
  }
}
