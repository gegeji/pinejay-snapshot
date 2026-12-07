import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getReadonlyDb, getWritableDb } from './connection.js';
import { identityCandidates } from './identity-candidates.js';
import {
  applyRowFingerprintSchema,
  refreshRowFingerprints,
  registerRowFingerprint,
  rowFingerprintSql,
} from './row-fingerprints.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

const EXPRESSION = `chronicle_sha256('test-v1' || char(31) || COALESCE(x.name, ''))`;
registerRowFingerprint({ store: 'test_store', table: 'entity_names', columns: ['name'], expression: EXPRESSION });

let testDir: string;
let dbPath: string;

beforeEach(() => {
  ({ testDir, dbPath } = setupChronicleTestDb('row-fingerprints-'));
  const db = getWritableDb();
  db.exec(`INSERT INTO entities (id, type, canonical_name, display_name, first_mentioned, last_updated)
             VALUES (2, 'person', '甲', '甲', '2026-01-01', '2026-01-01');
           INSERT INTO entity_names (id, entity_id, name, kind, created_at)
             VALUES (10, 2, '阿甲', 'name', '2026-01-01'), (11, 2, '甲哥', 'name', '2026-01-01');`);
  applyRowFingerprintSchema(db);
});

afterEach(() => teardownChronicleTestDb(testDir));

function values(db = getReadonlyDb()) {
  const { join, fingerprint } = rowFingerprintSql('test_store', 'entity_names', EXPRESSION);
  return db
    .prepare(
      `SELECT x.id, rf.fingerprint AS stored, ${fingerprint} AS read, ${EXPRESSION} AS computed
         FROM entity_names x ${join} WHERE x.id IN (10, 11) ORDER BY x.id`,
    )
    .all() as Array<{ id: number; stored: string | null; read: string; computed: string }>;
}

describe('row fingerprints', () => {
  it('stores what the expression computes and reads it back', () => {
    for (const row of values()) {
      expect(row.stored).toBe(row.computed);
      expect(row.read).toBe(row.computed);
    }
  });

  it('reads an unregistered or changed expression as the expression itself', () => {
    expect(rowFingerprintSql('test_store', 'entity_names', `chronicle_sha256(x.name)`)).toEqual({
      join: '',
      fingerprint: `chronicle_sha256(x.name)`,
    });
    expect(rowFingerprintSql('other_store', 'entity_names', EXPRESSION).join).toBe('');
  });

  it('clears on any write to a listed column, from any connection, and refills', () => {
    const before = values();
    const other = new Database(dbPath);
    try {
      other.prepare(`UPDATE entity_names SET name = '甲兄' WHERE id = 10`).run();
      other.prepare(`UPDATE entity_names SET perspective_id = 2 WHERE id = 11`).run();
    } finally {
      other.close();
    }
    const after = values();
    expect(after[0]!.stored).toBeNull();
    expect(after[0]!.read).toBe(after[0]!.computed);
    expect(after[0]!.read).not.toBe(before[0]!.read);
    expect(after[1]!.stored).toBe(before[1]!.stored);
    expect(refreshRowFingerprints(getWritableDb())).toBe(1);
    for (const row of values()) expect(row.stored).toBe(row.computed);
  });

  it('follows inserts and deletes and ignores another definition', () => {
    const db = getWritableDb();
    db.exec(`INSERT OR IGNORE INTO entity_names (id, entity_id, name, kind, created_at)
               VALUES (12, 2, '老甲', 'name', '2026-01-01');
             DELETE FROM entity_names WHERE id = 11;`);
    const rows = db
      .prepare(`SELECT row_id, fingerprint FROM row_fingerprints WHERE store = 'test_store' ORDER BY row_id`)
      .all();
    expect(rows).toEqual([expect.objectContaining({ row_id: 10 }), { row_id: 12, fingerprint: null }]);
    db.exec(`UPDATE row_fingerprints SET definition = 'old', fingerprint = 'stale' WHERE row_id = 10`);
    const first = values()[0]!;
    expect(first.stored).toBeNull();
    expect(first.read).toBe(first.computed);
    applyRowFingerprintSchema(db);
    for (const row of values()) expect(row.stored).toBe(row.computed);
  });
});

describe('identity candidates between writes', () => {
  it('lists once until a write by this or another connection', () => {
    const db = getReadonlyDb();
    const first = identityCandidates(db);
    expect(identityCandidates(db)).toBe(first);
    const other = new Database(dbPath);
    try {
      other.exec(`INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
                    VALUES ('person', '阿甲', '阿甲', '2026-01-01', '2026-01-01')`);
    } finally {
      other.close();
    }
    const second = identityCandidates(db);
    expect(second).not.toBe(first);
    const writer = getWritableDb();
    const own = identityCandidates(writer);
    writer.exec(`UPDATE entities SET display_name = '甲' WHERE id = 2`);
    expect(identityCandidates(writer)).not.toBe(own);
  });
});
