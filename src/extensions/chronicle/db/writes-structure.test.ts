import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { getWritableDb } from './connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addEntity, STRUCTURE_OPS } from './writes-structure.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('writes-structure-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

type AuditRow = {
  actor: string;
  action: string;
  reason: string | null;
  table_name: string;
  row_id: string;
  old_values: string | null;
  new_values: string | null;
};

function lastAudit(table: string, rowId: string): AuditRow | undefined {
  const db = getWritableDb();
  return db
    .prepare(
      `SELECT actor, action, reason, table_name, row_id, old_values, new_values
       FROM audit_log WHERE table_name = ? AND row_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(table, rowId) as AuditRow | undefined;
}

describe('addEntity', () => {
  it('inserts an entity row and writes one INSERT audit row', () => {
    const r = addEntity({ type: 'person', canonicalName: 'alice', displayName: 'Alice', aliases: '["A"]' }, '编纂官');
    expect(r.id).toBeGreaterThan(0);
    expect(r.message).toBe(`Entity added: Alice (id=${r.id})`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM entities WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.type).toBe('person');
    expect(row.canonical_name).toBe('alice');
    expect(row.display_name).toBe('Alice');
    expect(row.aliases).toBe('["A"]');
    expect(row.first_mentioned).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(row.last_updated).toBe(row.first_mentioned);

    const audit = lastAudit('entities', String(r.id));
    expect(audit?.actor).toBe('编纂官');
    expect(audit?.action).toBe('INSERT');
    expect(audit?.reason).toBe('add-entity');
    const parsed = JSON.parse(audit?.new_values ?? '{}');
    expect(parsed.id).toBe(r.id);
    expect(parsed.canonical_name).toBe('alice');
  });

  it("treats 'null' string and empty aliases as SQL NULL", () => {
    const r = addEntity({ type: 'place', canonicalName: 'home', displayName: 'Home', aliases: 'null' }, 'test');
    const db = getWritableDb();
    const row = db.prepare(`SELECT * FROM entities WHERE id = ?`).get(r.id) as Record<string, unknown>;
    expect(row.aliases).toBeNull();
  });

  it('does not judge an entity by how its name reads', () => {
    for (const name of ['张三和李四', '2025年3月乔迁宴宾客', '同事们']) {
      expect(addEntity({ type: 'group', canonicalName: name, displayName: name }, '编纂官').id).toBeGreaterThan(0);
    }
  });
});

describe('STRUCTURE_OPS', () => {
  it('add-entity argv shape works', () => {
    const r = STRUCTURE_OPS['add-entity'](['person', 'eve', 'Eve', '["e"]', 'null'], 't');
    expect(r.message).toMatch(/^Entity added: Eve \(id=\d+\)$/);
  });

  it('add-entity refuses entity metadata instead of dropping it', () => {
    expect(() => STRUCTURE_OPS['add-entity'](['person', 'frank', 'Frank', '', '{"k":1}'], 't')).toThrow(
      /metadata is not stored/,
    );
  });
});
