import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getReadonlyDb, getWritableDb } from './connection.js';
import { foldedAliasAdditions, normalizeHan } from './han-normalize.js';
import { listEntities, search, type MultiSectionResult } from './queries.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addEntity } from './writes-structure.js';

const ACTOR = 'name-match-characterization';

const HAN_XUAN_TRAD = '軒';
const HAN_XUAN_SIMP = '轩';

let testDir: string;
let idA: number;
let idB: number;
let idC: number;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('name-match-'));

  idA = addEntity({ type: 'person', canonicalName: '示例一軒', displayName: '示例一軒' }, ACTOR).id;

  idB = addEntity({ type: 'person', canonicalName: '示例轩', displayName: '示例轩' }, ACTOR).id;

  const info = getWritableDb()
    .prepare(
      `INSERT INTO entities (type, canonical_name, display_name, aliases, first_mentioned, last_updated)
       VALUES ('person', '示例偉', '示例偉', NULL, '2026-01-01', '2026-01-02')`,
    )
    .run();
  idC = Number(info.lastInsertRowid);
});

afterEach(() => teardownChronicleTestDb(testDir));

function sectionNames(res: MultiSectionResult, heading: string): string[] {
  const sec = res.sections.find((s) => s.heading === heading);
  return (sec?.table.rows ?? []).map((r) => String(r.display_name ?? ''));
}

describe('han-normalize folding path (write-side arm of the name-match layer)', () => {
  it('folds the incident character 軒 (U+8ED2) → 轩 (U+8F69)', () => {
    expect(HAN_XUAN_TRAD).not.toBe(HAN_XUAN_SIMP);
    expect(HAN_XUAN_TRAD.codePointAt(0)).toBe(0x8ed2);
    expect(HAN_XUAN_SIMP.codePointAt(0)).toBe(0x8f69);
    expect(normalizeHan('示例一軒')).toBe('示例一轩');
    expect(normalizeHan('示例轩')).toBe('示例轩');
  });

  it('foldedAliasAdditions stores the simplified form for a traditional name', () => {
    expect(foldedAliasAdditions('示例一軒', '示例一軒', [])).toEqual(['示例一轩']);
    expect(foldedAliasAdditions('示例轩', '示例轩', [])).toEqual([]);
  });

  it('the write path persists the folded alias (A) and none for a simplified name (B)', () => {
    const db = getReadonlyDb();
    const aliasesA = (db.prepare('SELECT aliases FROM entities WHERE id = ?').get(idA) as { aliases: string | null })
      .aliases;
    const aliasesB = (db.prepare('SELECT aliases FROM entities WHERE id = ?').get(idB) as { aliases: string | null })
      .aliases;
    expect(aliasesA).not.toBeNull();
    expect(JSON.parse(aliasesA as string)).toContain('示例一轩');
    expect(aliasesB).toBeNull();
  });
});

describe('nameMatchSql LIKE layer: query-side normalization arm ($likeNorm/$kwNorm/$qNorm)', () => {
  it('search: the 简体 needle 示例轩 also finds 示例轩 (raw arm)', () => {
    expect(sectionNames(search({ keyword: '示例轩' }), 'Entities')).toContain('示例轩');
  });

  it('search: a 繁体 needle 示例軒 finds 示例轩 in the Entities section', () => {
    expect(sectionNames(search({ keyword: '示例軒' }), 'Entities')).toContain('示例轩');
  });

  it('listEntities: a 繁体 needle 示例軒 finds 示例轩', () => {
    const rows = listEntities({ q: '示例軒' }).rows.map((r) => String(r.display_name ?? ''));
    expect(rows).toContain('示例轩');
  });

  it('normalization does not over-match: 示例軒 does not also return 示例一軒', () => {
    expect(sectionNames(search({ keyword: '示例軒' }), 'Entities')).not.toContain('示例一軒');
  });
});

describe('nameMatchSql LIKE layer: raw arm ($like/$kw/$q) and the incident mechanism', () => {
  it('search: the exact 繁体 orthography 示例偉 finds 示例偉 (raw arm)', () => {
    expect(sectionNames(search({ keyword: '示例偉' }), 'Entities')).toContain('示例偉');
  });

  it('search: a 简体 needle 示例伟 does NOT find the alias-less 繁体 row (the pre-fix bug shape)', () => {
    expect(sectionNames(search({ keyword: '示例伟' }), 'Entities')).not.toContain('示例偉');
  });
});

describe('nameMatchSql LIKE layer: write-path folded alias (raw arm on aliases)', () => {
  it('search: a 简体 needle 示例一轩 finds the 繁体-stored 示例一軒 via its folded alias', () => {
    expect(sectionNames(search({ keyword: '示例一轩' }), 'Entities')).toContain('示例一軒');
  });

  it('search: the exact 繁体 needle 示例一軒 also finds 示例一軒', () => {
    expect(sectionNames(search({ keyword: '示例一軒' }), 'Entities')).toContain('示例一軒');
  });

  it('idC is seeded (guards the raw-insert fixture)', () => {
    expect(idC).toBeGreaterThan(0);
  });
});
