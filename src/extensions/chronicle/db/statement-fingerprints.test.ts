import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getReadonlyDb, getWritableDb } from './connection.js';
import { applyWriteOp } from './dispatch.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import {
  applyStatementFingerprintSchema,
  refreshStatementFingerprints,
  STATEMENT_FINGERPRINT_JOIN,
  STORED_STATEMENT_FINGERPRINT_SQL,
} from './statement-fingerprints.js';

const ORIGINAL = `chronicle_sha256(json_array(s.fragment_id,f.raw_text,s.span_start,s.span_end,s.excerpt,
  s.subject_id,s.kind,s.attribute,s.object_id,s.object_as,s.value,s.content,s.holder_id,s.hedged,
  s.said_at,s.valid_from,s.valid_to,s.time_text,s.rank))`;

let testDir: string;
let dbPath: string;

beforeEach(() => {
  ({ testDir, dbPath } = setupChronicleTestDb('statement-fingerprints-'));
  const db = getWritableDb();
  db.exec(`INSERT INTO fragments(id,raw_text,conversation_date) VALUES
      (1,'我昨晚喝茶，今天在家。','2026-09-20'),(2,'她说明天去北京。','2026-09-21');
    INSERT INTO statements(id,fragment_id,subject_id,kind,content,excerpt,said_at,holder_id,created_at,created_by,span_start,span_end,hedged)
    VALUES (1,1,1,'happened','喝茶','我昨晚喝茶','2026-09-20',1,'2026-09-20','test',0,5,0),
           (2,1,1,'fact','在家','今天在家','2026-09-20',1,'2026-09-20','test',6,10,1),
           (3,2,1,'plan','去北京','明天去北京','2026-09-21',1,'2026-09-21','test',2,7,0);`);
  refreshStatementFingerprints(db);
});

afterEach(() => teardownChronicleTestDb(testDir));

function fingerprints(db = getReadonlyDb()) {
  return db
    .prepare(
      `SELECT s.id, sf.fingerprint AS stored, ${STORED_STATEMENT_FINGERPRINT_SQL} AS read, ${ORIGINAL} AS original
         FROM statements s JOIN fragments f ON f.id = s.fragment_id ${STATEMENT_FINGERPRINT_JOIN}
        ORDER BY s.id`,
    )
    .all() as Array<{ id: number; stored: string | null; read: string; original: string }>;
}

function expectReadsOriginal(db = getReadonlyDb()) {
  for (const row of fingerprints(db)) expect(row.read).toBe(row.original);
}

describe('statement fingerprints', () => {
  it('stores for every statement exactly what the original expression computes', () => {
    const rows = fingerprints();
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.stored).toBe(row.original);
  });

  it('backfills on migrate and replaces values stored under another definition', () => {
    const db = getWritableDb();
    db.exec(`UPDATE statement_fingerprints SET definition = 'old', fingerprint = 'stale' WHERE statement_id = 1;
             DELETE FROM statement_fingerprints WHERE statement_id = 2;`);
    expect(fingerprints().find((r) => r.id === 1)!.stored).toBeNull();
    expectReadsOriginal();
    expect(applyStatementFingerprintSchema(db)).toBe(2);
    for (const row of fingerprints()) expect(row.stored).toBe(row.original);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM statement_fingerprints WHERE definition = 'old'`).get()).toEqual({
      n: 0,
    });
  });

  it('clears a value in the same write that changes an input, and reads the new content until refilled', () => {
    const db = getWritableDb();
    const before = fingerprints();
    db.prepare(`UPDATE statements SET content = '喝咖啡' WHERE id = 1`).run();
    db.prepare(`UPDATE fragments SET raw_text = '她说后天去北京。' WHERE id = 2`).run();
    const cleared = fingerprints();
    expect(cleared.map((r) => r.stored)).toEqual([null, before[1]!.stored, null]);
    expect(cleared[0]!.read).not.toBe(before[0]!.read);
    expect(cleared[2]!.read).not.toBe(before[2]!.read);
    expectReadsOriginal();
    expect(refreshStatementFingerprints(db)).toBe(2);
    for (const row of fingerprints()) expect(row.stored).toBe(row.original);
  });

  it('keeps the value when only a column outside the fingerprint changes', () => {
    const db = getWritableDb();
    const before = fingerprints();
    db.prepare(`UPDATE statements SET retracted_at = '2026-09-22' WHERE id = 2`).run();
    expect(fingerprints()[1]!.stored).toBe(before[1]!.stored);
  });

  it('follows inserts, deletes, id changes and fragment replacement', () => {
    const db = getWritableDb();
    db.exec(`INSERT INTO statements(id,fragment_id,subject_id,kind,content,excerpt,said_at,holder_id,created_at,created_by,span_start,span_end)
             VALUES (4,2,1,'fact','北京','北京','2026-09-21',1,'2026-09-21','test',5,7)`);
    expect(fingerprints().find((r) => r.id === 4)!.stored).toBeNull();
    db.exec(`UPDATE statements SET id = 5 WHERE id = 4`);
    expect(db.prepare(`SELECT statement_id FROM statement_fingerprints WHERE statement_id IN (4,5)`).all()).toEqual([
      { statement_id: 5 },
    ]);
    db.exec(`DELETE FROM statements WHERE id = 5`);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM statement_fingerprints WHERE statement_id = 5`).get()).toEqual({
      n: 0,
    });
    // INSERT OR REPLACE on a fragment deletes and re-inserts it without the delete trigger.
    refreshStatementFingerprints(db);
    db.pragma('foreign_keys = OFF');
    db.exec(`INSERT OR REPLACE INTO fragments(id,raw_text,conversation_date) VALUES (1,'我昨晚喝了茶。','2026-09-20')`);
    db.pragma('foreign_keys = ON');
    expect(
      fingerprints()
        .filter((r) => r.stored === null)
        .map((r) => r.id),
    ).toEqual([1, 2]);
    expectReadsOriginal();
  });

  it('a write under another conflict policy still clears the value', () => {
    const db = getWritableDb();
    db.exec(`UPDATE OR IGNORE statements SET content = '喝咖啡' WHERE id = 1;
             DELETE FROM statements WHERE id = 3;
             INSERT OR IGNORE INTO statement_fingerprints(statement_id, definition, fingerprint)
               SELECT 3, definition, 'stale' FROM statement_fingerprints LIMIT 1;
             INSERT OR IGNORE INTO statements(id,fragment_id,subject_id,kind,content,excerpt,said_at,holder_id,created_at,created_by,span_start,span_end)
               VALUES (3,2,1,'plan','去上海','明天去北京','2026-09-21',1,'2026-09-21','test',2,7);`);
    const rows = fingerprints();
    expect(rows[0]!.stored).toBeNull();
    expect(rows[2]!.stored).toBeNull();
    expectReadsOriginal();
  });

  it('stays correct when another connection without the hash function writes', () => {
    const other = new Database(dbPath);
    try {
      other.prepare(`UPDATE statements SET valid_from = '2026-09-18' WHERE id = 1`).run();
      other.prepare(`UPDATE fragments SET raw_text = '她说下周去北京。' WHERE id = 2`).run();
    } finally {
      other.close();
    }
    const rows = fingerprints();
    expect(rows.map((r) => r.stored === null)).toEqual([true, false, true]);
    expectReadsOriginal();
  });

  it('refills after every write op the writer applies', () => {
    const db = getWritableDb();
    db.prepare(`UPDATE statements SET content = '喝咖啡' WHERE id = 1`).run();
    const result = applyWriteOp({ op: 'retract-statement', argv: ['3', '测试撤回'], actor: 'test' });
    expect(result.ok).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM statement_fingerprints WHERE fingerprint IS NULL`).get()).toEqual({
      n: 0,
    });
    for (const row of fingerprints()) expect(row.stored).toBe(row.original);
  });
});
