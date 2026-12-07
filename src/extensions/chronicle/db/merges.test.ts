import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { configureConnectionForTest, getWritableDb, _resetConnectionForTest } from './connection.js';
import { foldableMergeAlias, mergeEntity, unmergeEntity } from './merges.js';
import { applyInitSchema, applyMigrations } from './schema.js';
import { openMigratedChronicleDb } from './test-support.js';

let dir: string;
let dbPath: string;

function freshDb() {
  openMigratedChronicleDb(dbPath);
  const db = getWritableDb();
  return db;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chron-merge-'));
  dbPath = join(dir, 'chronicle.db');
});

afterEach(() => {
  _resetConnectionForTest();
  rmSync(dir, { recursive: true, force: true });
});

function insertEntity(
  db: import('better-sqlite3').Database,
  o: { type?: string; canonical_name: string; display_name: string; aliases?: string[] },
): number {
  const r = db
    .prepare(
      `INSERT INTO entities (type, canonical_name, display_name, aliases, first_mentioned, last_updated)
       VALUES ($type, $cn, $dn, $al, $now, $now)`,
    )
    .run({
      type: o.type ?? 'person',
      cn: o.canonical_name,
      dn: o.display_name,
      al: o.aliases ? JSON.stringify(o.aliases) : null,
      now: '2026-01-01T00:00:00Z',
    });
  return Number(r.lastInsertRowid);
}

function aliasesOf(db: import('better-sqlite3').Database, id: number): string[] {
  return JSON.parse((db.prepare(`SELECT aliases FROM entities WHERE id = ?`).get(id) as { aliases: string }).aliases);
}

describe('schema: merge surface', () => {
  it('entities has a merged_into column and entity_merges table exists', () => {
    const db = freshDb();
    const cols = (db.prepare(`PRAGMA table_info(entities)`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('merged_into');

    const tbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='entity_merges'`).get() as
      { name?: string } | undefined;
    expect(tbl?.name).toBe('entity_merges');
  });

  it('migration adds merged_into + entity_merges to a pre-existing DB missing them', () => {
    configureConnectionForTest({ dbPath });
    const db = getWritableDb();
    applyInitSchema(db);
    db.exec(`DROP TABLE IF EXISTS entity_merges;`);
    applyMigrations(db);
    applyMigrations(db);
    const tbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='entity_merges'`).get() as
      { name?: string } | undefined;
    expect(tbl?.name).toBe('entity_merges');
  });
});

describe('mergeEntity: tombstone + ledger + alias fold', () => {
  it('tombstones the merged entity, writes a ledger row, folds aliases into canonical', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: '示例锦', display_name: '示例锦', aliases: ['黄老师'] });
    const merged = insertEntity(db, {
      canonical_name: '丙老师（示例学校）',
      display_name: '丙老师（示例学校）',
      aliases: ['示理黄老师'],
    });

    const res = mergeEntity({ mergedId: merged, canonicalId: canon, reason: 'same person' }, '编纂官');
    expect(res.message).toContain(`#${merged}`);

    const row = db.prepare(`SELECT merged_into, display_name FROM entities WHERE id = ?`).get(merged) as {
      merged_into: number;
      display_name: string;
    };
    expect(row.merged_into).toBe(canon);
    expect(row.display_name).toBe(`丙老师（示例学校）［已并入#${canon}］`);

    const canonAliases = JSON.parse(
      (db.prepare(`SELECT aliases FROM entities WHERE id = ?`).get(canon) as { aliases: string }).aliases,
    ) as string[];
    expect(canonAliases).toEqual(['黄老师', '示理黄老师', '丙老师（示例学校）']);

    const ledger = db.prepare(`SELECT * FROM entity_merges WHERE merged_entity_id = ?`).get(merged) as {
      canonical_entity_id: number;
      folded_aliases: string;
      reversed_at: string | null;
    };
    expect(ledger.canonical_entity_id).toBe(canon);
    expect(ledger.reversed_at).toBeNull();
    expect(JSON.parse(ledger.folded_aliases)).toEqual(['示理黄老师', '丙老师（示例学校）']);
  });

  it('folds real names and misrecognitions but not placeholder names or descriptions', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: '示例巍', display_name: '示例巍', aliases: ['巍巍'] });
    const merged = insertEntity(db, {
      canonical_name: '示例秉（身份未核，片段#3510）',
      display_name: '示例秉（身份未核，片段#3510）',
      aliases: ['示例并', '林丙与丁某（夫妻）', '身份未详的男士', '示例巍（片段#12）'],
    });

    mergeEntity({ mergedId: merged, canonicalId: canon }, '核查官');

    const canonAliases = JSON.parse(
      (db.prepare(`SELECT aliases FROM entities WHERE id = ?`).get(canon) as { aliases: string }).aliases,
    ) as string[];
    expect(canonAliases).toEqual(['巍巍', '示例并', '示例秉']);
    const ledger = db.prepare(`SELECT folded_aliases FROM entity_merges WHERE merged_entity_id = ?`).get(merged) as {
      folded_aliases: string;
    };
    expect(JSON.parse(ledger.folded_aliases)).toEqual(['示例并', '示例秉']);

    const mergeId = (
      db.prepare(`SELECT id FROM entity_merges WHERE merged_entity_id = ?`).get(merged) as { id: number }
    ).id;
    unmergeEntity({ mergeId }, '核查官');
    const restored = JSON.parse(
      (db.prepare(`SELECT aliases FROM entities WHERE id = ?`).get(canon) as { aliases: string }).aliases,
    ) as string[];
    expect(restored).toEqual(['巍巍']);
  });

  it('folds place names with their brackets verbatim', () => {
    const db = freshDb();
    const canon = insertEntity(db, { type: 'place', canonical_name: '示例大学', display_name: '示例大学' });
    const merged = insertEntity(db, {
      type: 'place',
      canonical_name: '示例大学（南校区）',
      display_name: '示例大学（南校区）',
      aliases: ['EXU(S)', '示大南'],
    });

    mergeEntity({ mergedId: merged, canonicalId: canon }, '核查官');

    expect(aliasesOf(db, canon)).toEqual(['EXU(S)', '示大南', '示例大学（南校区）']);
  });

  it('folds joined and dated occurrence names verbatim', () => {
    const db = freshDb();
    const canon = insertEntity(db, { type: 'occurrence', canonical_name: '示例寅婚礼', display_name: '示例寅婚礼' });
    const merged = insertEntity(db, {
      type: 'occurrence',
      canonical_name: '示例寅与示例卯婚礼（2026-10-06）',
      display_name: '示例寅与示例卯婚礼（2026-10-06）',
      aliases: ['示例寅与示例卯婚礼'],
    });

    mergeEntity({ mergedId: merged, canonicalId: canon }, '编纂官');

    expect(aliasesOf(db, canon)).toEqual(['示例寅与示例卯婚礼', '示例寅与示例卯婚礼（2026-10-06）']);
  });

  it('folds organization names that join two words', () => {
    const db = freshDb();
    const canon = insertEntity(db, { type: 'organization', canonical_name: '经管学院', display_name: '经管学院' });
    const merged = insertEntity(db, {
      type: 'organization',
      canonical_name: '经济与管理学院',
      display_name: '经济与管理学院',
    });

    mergeEntity({ mergedId: merged, canonicalId: canon }, '编纂官');

    expect(aliasesOf(db, canon)).toEqual(['经济与管理学院']);
  });
});

describe('foldableMergeAlias', () => {
  it.each([
    ['示例并', '示例并'],
    ['示例秉', '示例秉'],
    ['丙老师（示例学校）', '丙老师（示例学校）'],
    ['示例宇（音）', '示例宇（音）'],
    ['示例实验学校（初中）', '示例实验学校（初中）'],
    ['Tom (UK)', 'Tom (UK)'],
    ['老王#1', '老王#1'],
    ['示例秉（身份未核，片段#3510）', '示例秉'],
    ['示例巍 (片段#12)', '示例巍'],
    ['示例壬和林丙的群', '示例壬和林丙的群'],
    ['林丙与丁某（夫妻）', null],
    ['例甲辛、例甲壬', null],
    ['身份未详的男士', null],
    ['某人片段#88', null],
    ['（身份未详）', null],
    ['', null],
    [null, null],
  ])('person %s → %s', (name, expected) => {
    expect(foldableMergeAlias(name, 'person')).toBe(expected);
  });

  it('keeps single names that merely contain 和 or 与', () => {
    expect(foldableMergeAlias('和珅', 'person')).toBe('和珅');
    expect(foldableMergeAlias('示例和平', 'person')).toBe('示例和平');
  });

  it('applies the joined-names rule only to people and groups', () => {
    expect(foldableMergeAlias('林丙与丁某', 'group')).toBeNull();
    expect(foldableMergeAlias('经济与管理学院', 'organization')).toBe('经济与管理学院');
    expect(foldableMergeAlias('示例寅与示例卯婚礼（2026-10-06）', 'occurrence')).toBe(
      '示例寅与示例卯婚礼（2026-10-06）',
    );
    expect(foldableMergeAlias('南海（佛山）', 'place')).toBe('南海（佛山）');
    expect(foldableMergeAlias('清明上公墓祭拜（2026-04-05）', 'occurrence')).toBe('清明上公墓祭拜（2026-04-05）');
  });

  it('rejects self-merge, cross-type merge, missing ids, and already-merged inputs', () => {
    const db = freshDb();
    const a = insertEntity(db, { canonical_name: 'A', display_name: 'A' });
    const b = insertEntity(db, { canonical_name: 'B', display_name: 'B' });
    const place = insertEntity(db, { type: 'place', canonical_name: 'P', display_name: 'P' });

    expect(() => mergeEntity({ mergedId: a, canonicalId: a }, 'x')).toThrow(/self/i);
    expect(() => mergeEntity({ mergedId: a, canonicalId: place }, 'x')).toThrow(/type/i);
    expect(() => mergeEntity({ mergedId: 99999, canonicalId: a }, 'x')).toThrow(/not found/i);

    mergeEntity({ mergedId: a, canonicalId: b }, 'x');
    expect(() => mergeEntity({ mergedId: a, canonicalId: b }, 'x')).toThrow(/already merged/i);
  });

  it('refuses to merge away an entity that is already another merge canonical', () => {
    const db = freshDb();
    const a = insertEntity(db, { canonical_name: 'A', display_name: 'A' });
    const b = insertEntity(db, { canonical_name: 'B', display_name: 'B' });
    const c = insertEntity(db, { canonical_name: 'C', display_name: 'C' });

    mergeEntity({ mergedId: c, canonicalId: b }, 'x');
    expect(() => mergeEntity({ mergedId: b, canonicalId: a }, 'x')).toThrow(/already the canonical/i);

    const rows = db.prepare(`SELECT id, merged_into FROM entities ORDER BY id`).all() as Array<{
      id: number;
      merged_into: number | null;
    }>;
    const tombstones = new Set(rows.filter((r) => r.merged_into !== null).map((r) => r.id));
    for (const r of rows) expect(tombstones.has(r.merged_into ?? -1)).toBe(false);
  });
});

type Db = import('better-sqlite3').Database;

function insertStatement(
  db: Db,
  o: { subject: number; object?: number; holder?: number; occurrence?: number },
): number {
  db.prepare(
    `INSERT OR IGNORE INTO fragments (id, raw_text, created_at) VALUES (1, '原文', '2026-01-01T00:00:00Z')`,
  ).run();
  const r = db
    .prepare(
      `INSERT INTO statements
         (fragment_id, span_start, span_end, excerpt, subject_id, object_id, holder_id, occurrence_id, kind, content,
          said_at, rank, created_at, created_by)
       VALUES (1, 0, 1, '原', $s, $o, $h, $oc, 'fact', 'x', '2026-01-01', 'normal', '2026-01-01', 'test')`,
    )
    .run({ s: o.subject, o: o.object ?? null, h: o.holder ?? null, oc: o.occurrence ?? null });
  return Number(r.lastInsertRowid);
}

function insertName(db: Db, entityId: number, name: string, kind: string, perspective?: number): number {
  const r = db
    .prepare(
      `INSERT INTO entity_names (entity_id, name, kind, perspective_id, created_at)
       VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')`,
    )
    .run(entityId, name, kind, perspective ?? null);
  return Number(r.lastInsertRowid);
}

function setParent(db: Db, occurrence: number, parent: number): void {
  db.prepare(
    `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES (?, ?, 'test', '2026-01-01')`,
  ).run(occurrence, parent);
}

describe('mergeEntity: statement layer repoint', () => {
  it('moves the statements and names of the merged entity onto the canonical and records them in the ledger', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: 'C', display_name: 'C' });
    const merged = insertEntity(db, { canonical_name: 'M', display_name: 'M' });
    const other = insertEntity(db, { canonical_name: 'O', display_name: 'O' });
    const asSubject = insertStatement(db, { subject: merged, object: other });
    const asHolder = insertStatement(db, { subject: other, holder: merged });
    const own = insertName(db, merged, '小M', 'address_term');
    const seenBy = insertName(db, other, '老O', 'address_term', merged);

    mergeEntity({ mergedId: merged, canonicalId: canon }, 'x');

    expect(db.prepare(`SELECT subject_id, object_id FROM statements WHERE id=?`).get(asSubject)).toEqual({
      subject_id: canon,
      object_id: other,
    });
    expect(db.prepare(`SELECT holder_id FROM statements WHERE id=?`).get(asHolder)).toEqual({ holder_id: canon });
    expect(db.prepare(`SELECT entity_id FROM entity_names WHERE id=?`).get(own)).toEqual({ entity_id: canon });
    expect(db.prepare(`SELECT perspective_id FROM entity_names WHERE id=?`).get(seenBy)).toEqual({
      perspective_id: canon,
    });
    const ledger = db.prepare(`SELECT repointed FROM entity_merges WHERE merged_entity_id=?`).get(merged) as {
      repointed: string;
    };
    expect(JSON.parse(ledger.repointed)).toEqual(
      expect.arrayContaining([
        { t: 'stmt', id: asSubject, cols: ['subject_id'] },
        { t: 'stmt', id: asHolder, cols: ['holder_id'] },
        { t: 'name', id: own },
        { t: 'namep', id: seenBy },
      ]),
    );
  });

  it('leaves a name the canonical already has where it was instead of failing on the duplicate', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: 'C', display_name: 'C' });
    const merged = insertEntity(db, { canonical_name: 'M', display_name: 'M' });
    insertName(db, canon, '小C', 'address_term');
    const clash = insertName(db, merged, '小C', 'address_term');

    mergeEntity({ mergedId: merged, canonicalId: canon }, 'x');

    expect(db.prepare(`SELECT entity_id FROM entity_names WHERE id=?`).get(clash)).toEqual({ entity_id: merged });
  });
});

describe('mergeEntity: occurrence parts', () => {
  it('moves the parts and the parent of the merged occurrence onto the canonical, and drops a part of itself', () => {
    const db = freshDb();
    const occ = (name: string) => insertEntity(db, { type: 'occurrence', canonical_name: name, display_name: name });
    const kept = occ('K');
    const merged = occ('M');
    const parent = occ('P');
    const part = occ('Part');
    const self = occ('Self');
    setParent(db, merged, parent);
    setParent(db, part, merged);
    setParent(db, self, merged);
    setParent(db, kept, merged);

    mergeEntity({ mergedId: merged, canonicalId: kept }, 'x');

    const parents = db.prepare(`SELECT occurrence_id, parent_id FROM occurrence_parents ORDER BY occurrence_id`).all();
    expect(parents).toEqual(
      expect.arrayContaining([
        { occurrence_id: part, parent_id: kept },
        { occurrence_id: self, parent_id: kept },
        { occurrence_id: kept, parent_id: parent },
      ]),
    );
    expect(parents).toHaveLength(3);
  });
});

describe('unmergeEntity: round-trip restoration', () => {
  function snapshotState(db: Db) {
    return {
      entities: db.prepare(`SELECT id, display_name, aliases, merged_into FROM entities ORDER BY id`).all(),
      statements: db
        .prepare(`SELECT id, subject_id, object_id, holder_id, occurrence_id FROM statements ORDER BY id`)
        .all(),
      names: db.prepare(`SELECT id, entity_id, name, perspective_id FROM entity_names ORDER BY id`).all(),
      parents: db.prepare(`SELECT occurrence_id, parent_id FROM occurrence_parents ORDER BY occurrence_id`).all(),
    };
  }

  it('merge then unmerge restores entities, statements, names and occurrence parts', () => {
    const db = freshDb();
    const occ = (name: string) =>
      insertEntity(db, { type: 'occurrence', canonical_name: name, display_name: name, aliases: [`${name}别名`] });
    const canon = occ('K');
    const merged = occ('M');
    const parent = occ('P');
    const part = occ('Part');
    const person = insertEntity(db, { canonical_name: 'O', display_name: 'O' });
    setParent(db, merged, parent);
    setParent(db, part, merged);
    setParent(db, canon, merged);
    insertStatement(db, { subject: person, occurrence: merged });
    insertStatement(db, { subject: person, object: merged });
    insertName(db, merged, '旧称', 'name');
    insertName(db, person, '老O', 'address_term', merged);

    const before = snapshotState(db);

    const merge = mergeEntity({ mergedId: merged, canonicalId: canon }, 'x');
    const ledgerId = Number(/ledger #(\d+)/.exec(merge.message)![1]);
    expect(snapshotState(db)).not.toEqual(before);

    unmergeEntity({ mergeId: ledgerId }, 'x');

    expect(snapshotState(db)).toEqual(before);
    expect(
      (db.prepare(`SELECT reversed_at FROM entity_merges WHERE id=?`).get(ledgerId) as { reversed_at: string | null })
        .reversed_at,
    ).not.toBeNull();
  });

  it('skips ledger entries written for the removed tables', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: 'C', display_name: 'C' });
    const merged = insertEntity(db, { canonical_name: 'M', display_name: 'M' });
    const merge = mergeEntity({ mergedId: merged, canonicalId: canon }, 'x');
    const ledgerId = Number(/ledger #(\d+)/.exec(merge.message)![1]);
    db.prepare(`UPDATE entity_merges SET repointed = ?, dropped = ? WHERE id = ?`).run(
      JSON.stringify([
        { t: 'ee', event_id: 1, role: 'participant' },
        { t: 'rel', id: 5, src: true, tgt: false },
        { t: 'obs', id: 3 },
      ]),
      JSON.stringify([
        { t: 'ee', event_id: 2, role: 'participant' },
        { t: 'rel', row: { relation_type: 'friend' } },
      ]),
      ledgerId,
    );

    expect(() => unmergeEntity({ mergeId: ledgerId }, 'x')).not.toThrow();
    expect(db.prepare(`SELECT merged_into FROM entities WHERE id=?`).get(merged)).toEqual({ merged_into: null });
  });

  it('rejects double-unmerge', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: 'C', display_name: 'C' });
    const merged = insertEntity(db, { canonical_name: 'M', display_name: 'M' });
    const merge = mergeEntity({ mergedId: merged, canonicalId: canon }, 'x');
    const ledgerId = Number(/ledger #(\d+)/.exec(merge.message)![1]);
    unmergeEntity({ mergeId: ledgerId }, 'x');
    expect(() => unmergeEntity({ mergeId: ledgerId }, 'x')).toThrow(/already reversed/i);
  });
});

import { applyWriteOp } from './dispatch.js';

describe('dispatch: merge-entity / unmerge-entity ops', () => {
  it('routes merge-entity and unmerge-entity through applyWriteOp', () => {
    const db = freshDb();
    const canon = insertEntity(db, { canonical_name: 'C', display_name: 'C' });
    const merged = insertEntity(db, { canonical_name: 'M', display_name: 'M' });

    const r1 = applyWriteOp({ op: 'merge-entity', argv: [String(merged), String(canon), 'dupe'], actor: '编纂官' });
    expect(r1.ok).toBe(true);
    expect(
      (db.prepare(`SELECT merged_into FROM entities WHERE id=?`).get(merged) as { merged_into: number }).merged_into,
    ).toBe(canon);

    const ledgerId = (db.prepare(`SELECT id FROM entity_merges WHERE merged_entity_id=?`).get(merged) as { id: number })
      .id;
    const r2 = applyWriteOp({ op: 'unmerge-entity', argv: [String(ledgerId)], actor: '编纂官' });
    expect(r2.ok).toBe(true);
    expect(
      (db.prepare(`SELECT merged_into FROM entities WHERE id=?`).get(merged) as { merged_into: number | null })
        .merged_into,
    ).toBeNull();
  });
});
