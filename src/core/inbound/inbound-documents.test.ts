import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ensureSchema } from '../../shared/db/session-db.js';
import { urlHash, writePrefetched, prunePrefetchedExpired } from './inbound-documents.js';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'pf-content-'));
  const path = join(dir, 'inbound.db');
  ensureSchema(path, 'inbound');
  return { db: new Database(path), dir };
}

describe('urlHash', () => {
  it('returns 16-char hex sha256 prefix', () => {
    const h = urlHash('https://x.com/u/status/1');
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(h).toBe(urlHash('https://x.com/u/status/1'));
  });

  it('different URLs produce different hashes', () => {
    expect(urlHash('https://x.com/u/status/1')).not.toBe(urlHash('https://x.com/u/status/2'));
  });
});

describe('writePrefetched', () => {
  it('inserts a row per item', () => {
    const { db, dir } = freshDb();
    try {
      writePrefetched(db, [
        {
          url: 'https://x.com/u/status/1',
          title: 'T',
          content: 'body one',
          source: 'jina',
        },
        {
          url: 'https://mp.weixin.qq.com/s/abc',
          content: 'body two',
          source: 'wechat_ua',
        },
      ]);
      const rows = db.prepare(`SELECT url, title, source FROM prefetched_content ORDER BY url`).all();
      expect(rows).toEqual([
        { url: 'https://mp.weixin.qq.com/s/abc', title: null, source: 'wechat_ua' },
        { url: 'https://x.com/u/status/1', title: 'T', source: 'jina' },
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces on duplicate url_hash (re-fetch updates body)', () => {
    const { db, dir } = freshDb();
    try {
      writePrefetched(db, [{ url: 'https://x.com/u/status/1', content: 'old', source: 'jina' }]);
      writePrefetched(db, [{ url: 'https://x.com/u/status/1', content: 'new', source: 'jina' }]);
      const row = db.prepare(`SELECT content_text FROM prefetched_content`).get() as { content_text: string };
      expect(row.content_text).toBe('new');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no-op on empty array', () => {
    const { db, dir } = freshDb();
    try {
      writePrefetched(db, []);
      const count = db.prepare(`SELECT COUNT(*) as n FROM prefetched_content`).get() as { n: number };
      expect(count.n).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('prunePrefetchedExpired', () => {
  it('removes rows older than 30 days', () => {
    const { db, dir } = freshDb();
    try {
      db.prepare(
        `INSERT INTO prefetched_content (url_hash, url, content_text, source, fetched_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run('aaaa000000000000', 'https://old.example/x', 'old', 'jina', '2020-01-01T00:00:00Z');
      writePrefetched(db, [{ url: 'https://x.com/u/status/1', content: 'new', source: 'jina' }]);
      const removed = prunePrefetchedExpired(db);
      expect(removed).toBe(1);
      const remaining = db.prepare(`SELECT COUNT(*) as n FROM prefetched_content`).get() as { n: number };
      expect(remaining.n).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
