import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { queryViewpoints } from './viewpoints.js';

let dir: string;
const prevEnv = process.env.MYKNOWLEDGEBASE_PATH;

function seedViewpoints(recent: unknown, index?: unknown): void {
  const vp = join(dir, 'language', 'viewpoints');
  mkdirSync(vp, { recursive: true });
  writeFileSync(join(vp, 'recent.json'), JSON.stringify(recent), 'utf8');
  if (index !== undefined) writeFileSync(join(vp, 'index.json'), JSON.stringify(index), 'utf8');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vp-test-'));
  process.env.MYKNOWLEDGEBASE_PATH = dir;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env.MYKNOWLEDGEBASE_PATH = prevEnv;
});

describe('queryViewpoints', () => {
  it('uses database totals and topics instead of stale index counts', () => {
    seedViewpoints([], { total_entries: 999, topics: [{ slug: 'reading', topic: '阅读', count: 999 }] });
    const db = new Database(join(dir, 'language', 'viewpoints', 'viewpoints.db'));
    db.exec(`CREATE TABLE viewpoints(id TEXT PRIMARY KEY,created_at TEXT,question TEXT,viewpoint TEXT,language TEXT,topic TEXT,source_title TEXT,source_author TEXT,source_publication TEXT,source_url TEXT,source_location TEXT,source_date TEXT,quote TEXT,tags_json TEXT);
      INSERT INTO viewpoints(id,created_at,viewpoint,topic) VALUES ('v1','2026-09-01','观点一',' reading '),('v2','2026-09-02','观点二','reading');`);
    db.close();
    const first = queryViewpoints({ limit: 1 });
    expect(first.total).toBe(2);
    expect(first.topics).toEqual([{ slug: 'reading', topic: '阅读', count: 2 }]);
    expect(first.nextOffset).toBe(1);
    expect(queryViewpoints({ limit: 1, offset: 1 }).nextOffset).toBeNull();
  });

  it('does not present old JSON as current data when the authoritative database fails', () => {
    seedViewpoints([{ id: 'old', viewpoint: '过时的旧记录' }], { total_entries: 1 });
    writeFileSync(join(dir, 'language', 'viewpoints', 'viewpoints.db'), 'not a database');
    const result = queryViewpoints();
    expect(result.entries).toEqual([]);
    expect(result.readErrors).toEqual([
      expect.objectContaining({
        source: 'viewpoints-database',
        failure: {
          code: 'tools_source_read_failed',
          message: { key: 'productError.toolsSourceReadFailed', params: { source: 'viewpoints-database' } },
        },
      }),
    ]);
  });
  it('pages through the complete JSONL archive beyond the former 200-entry cap', () => {
    const vp = join(dir, 'language', 'viewpoints');
    mkdirSync(vp, { recursive: true });
    const lines = Array.from({ length: 205 }, (_, i) =>
      JSON.stringify({
        id: `v${i}`,
        created_at: `2026-06-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
        viewpoint: `观点 ${i}`,
      }),
    );
    writeFileSync(join(vp, 'entries.jsonl'), lines.join('\n'), 'utf8');
    writeFileSync(join(vp, 'index.json'), JSON.stringify({ total_entries: 205 }), 'utf8');

    const first = queryViewpoints({ limit: 200 });
    const last = queryViewpoints({ offset: first.nextOffset!, limit: 200 });
    expect(first.entries).toHaveLength(200);
    expect(first.nextOffset).toBe(200);
    expect(last.entries).toHaveLength(5);
    expect(last.nextOffset).toBeNull();
    expect(last.entries[4].id).toBe('v0');
  });

  it('maps Ask Skill snake_case entries to camelCase, keeping the viewpoint anchor', () => {
    seedViewpoints(
      [
        {
          id: 'v1',
          created_at: '2026-06-14T02:00:00Z',
          question: '文章怎么解释影响力的因果链？',
          viewpoint: '他把散落的指控通过短视频放大成公共讨论。',
          language: 'zh',
          topic: 'the-economist/china',
          source: { title: 'The Economist', location: 'para 4', url: '', date: '2026-06-14' },
          quote: 'less a whistleblower than an amplifier',
          tags: ['china'],
        },
      ],
      { total_entries: 5, topics: [{ slug: 'the-economist-china', topic: 'the-economist/china', count: 3 }] },
    );

    const res = queryViewpoints();

    expect(res.entries).toHaveLength(1);
    const v = res.entries[0];
    expect(v.viewpoint).toBe('他把散落的指控通过短视频放大成公共讨论。');
    expect(v.question).toBe('文章怎么解释影响力的因果链？');
    expect(v.source.title).toBe('The Economist');
    expect(v.source.location).toBe('para 4');
    expect(v.quote).toBe('less a whistleblower than an amplifier');
    expect(v.tags).toEqual(['china']);
    expect(res.total).toBe(5);
    expect(res.topics[0].topic).toBe('the-economist/china');
    expect(res.readErrors).toHaveLength(0);
  });

  it('drops entries with no viewpoint and defaults missing source title', () => {
    seedViewpoints([
      { id: 'a', created_at: '2026-06-14T03:00:00Z', question: 'q', viewpoint: '有观点' },
      { id: 'b', created_at: '2026-06-14T04:00:00Z', question: 'q2', viewpoint: '' },
    ]);

    const res = queryViewpoints();
    expect(res.entries).toHaveLength(1);
    expect(res.entries[0].viewpoint).toBe('有观点');
    expect(res.entries[0].source.title).toBe('unknown source');
    expect(res.entries[0].language).toBe('unknown');
  });

  it('treats a missing store as empty without a read error', () => {
    const res = queryViewpoints();
    expect(res.entries).toHaveLength(0);
    expect(res.total).toBe(0);
    expect(res.readErrors).toHaveLength(0);
  });

  it('surfaces a corrupt recent.json as a read error', () => {
    const vp = join(dir, 'language', 'viewpoints');
    mkdirSync(vp, { recursive: true });
    writeFileSync(join(vp, 'recent.json'), '{ not valid json', 'utf8');

    const res = queryViewpoints();
    expect(res.entries).toHaveLength(0);
    expect(res.readErrors.some((e) => e.source === 'viewpoints-recent')).toBe(true);
  });

  it('returns empty when MyKnowledgeBase is disabled', () => {
    process.env.MYKNOWLEDGEBASE_PATH = '';
    const res = queryViewpoints();
    expect(res.entries).toHaveLength(0);
    expect(res.total).toBe(0);
    expect(res.readErrors).toHaveLength(0);
  });
});
