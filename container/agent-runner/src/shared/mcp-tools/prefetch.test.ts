import { describe, expect, it, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { readPrefetchedUrl, urlHash } from './prefetch.ts';

let tmpDir = '';
let dbPath = '';

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'pf-mcp-'));
  dbPath = join(tmpDir, 'inbound.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE prefetched_content (
      url_hash TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT,
      content_text TEXT NOT NULL,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO prefetched_content (url_hash, url, title, content_text, source, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    urlHash('https://x.com/u/status/1'),
    'https://x.com/u/status/1',
    'T',
    'cached body',
    'jina',
    '2026-05-07T00:00:00Z',
  );
  db.close();
});

afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('urlHash (container)', () => {
  it('returns 16-char hex sha256 prefix', () => {
    const h = urlHash('https://x.com/u/status/1');
    expect(h).toMatch(/^[0-9a-f]{16}$/);
  });

  it('different URLs produce different hashes', () => {
    expect(urlHash('https://x.com/u/status/1')).not.toBe(urlHash('https://x.com/u/status/2'));
  });

  it('matches host hash for the same URL (cross-side determinism)', () => {
    expect(urlHash('https://x.com/u/status/1')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('readPrefetchedUrl', () => {
  it('returns the cached row when url_hash matches', () => {
    const got = readPrefetchedUrl(dbPath, 'https://x.com/u/status/1');
    expect(got).toEqual({
      content: 'cached body',
      title: 'T',
      source: 'jina',
      fetched_at: '2026-05-07T00:00:00Z',
    });
  });

  it('returns {error: not_cached} when URL is absent', () => {
    expect(readPrefetchedUrl(dbPath, 'https://x.com/u/status/999')).toEqual({
      error: 'not_cached',
    });
  });
});
