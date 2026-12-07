import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWritableDb } from './connection.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { addFragment } from './writes-narrative.js';
import { ALLOWED_FIELDS, deleteEntity, deleteFragment, UPDATES_DELETES_OPS, updateField } from './updates-deletes.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('updates-deletes-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

function insertPendingTopic(context: string | null = null): number {
  const info = getWritableDb()
    .prepare(`INSERT INTO pending_topics (topic, context, created_at) VALUES ('x', ?, '2026-01-01T00:00:00Z')`)
    .run(context);
  return Number(info.lastInsertRowid);
}

function insertEntity(opts: { canonicalName?: string; type?: string } = {}): number {
  const db = getWritableDb();
  const info = db
    .prepare(`INSERT INTO entities (type, canonical_name, display_name) VALUES (?, ?, ?)`)
    .run(opts.type ?? 'person', opts.canonicalName ?? `name-${Math.random()}`, 'Display');
  return Number(info.lastInsertRowid);
}

function insertFragment(): number {
  const db = getWritableDb();
  const info = db
    .prepare(`INSERT INTO fragments (raw_text, created_at) VALUES (?, ?)`)
    .run('a fragment', '2026-01-01T00:00:00Z');
  return Number(info.lastInsertRowid);
}

function insertStatement(about: { subject?: number; occurrence?: number; fragment?: number }): number {
  const fragment = about.fragment ?? insertFragment();
  const info = getWritableDb()
    .prepare(
      `INSERT INTO statements
         (fragment_id, span_start, span_end, excerpt, subject_id, occurrence_id, kind, content, said_at, rank,
          created_at, created_by)
       VALUES (?, 0, 1, 'x', ?, ?, 'fact', 'x', '2026-01-01', 'normal', '2026-01-01', 'test')`,
    )
    .run(fragment, about.subject ?? 1, about.occurrence ?? null);
  return Number(info.lastInsertRowid);
}

function auditRows(table: string, rowId?: string) {
  const db = getWritableDb();
  if (rowId === undefined) {
    return db.prepare(`SELECT * FROM audit_log WHERE table_name = ? ORDER BY id ASC`).all(table) as Array<
      Record<string, unknown>
    >;
  }
  return db
    .prepare(`SELECT * FROM audit_log WHERE table_name = ? AND row_id = ? ORDER BY id ASC`)
    .all(table, rowId) as Array<Record<string, unknown>>;
}

function rowExists(table: string, where: string, params: unknown[]): boolean {
  const db = getWritableDb();
  const row = db.prepare(`SELECT 1 AS x FROM ${table} WHERE ${where} LIMIT 1`).get(...params);
  return row !== undefined;
}

describe('updateField', () => {
  it('updates an allowed field, bumps last_updated and writes one audit row with the diff', () => {
    const id = insertEntity();
    const r = updateField({ table: 'entities', id, field: 'display_name', value: 'Renamed' }, '编纂官');
    expect(r.message).toBe(`Updated entities#${id}: display_name = Renamed`);

    const db = getWritableDb();
    const row = db.prepare(`SELECT display_name, last_updated FROM entities WHERE id = ?`).get(id) as {
      display_name: string;
      last_updated: string | null;
    };
    expect(row.display_name).toBe('Renamed');
    expect(row.last_updated).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    const audits = auditRows('entities', String(id));
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('UPDATE');
    expect(audits[0].actor).toBe('编纂官');
    expect(audits[0].reason).toBe('update-entities');
    expect(JSON.parse(audits[0].old_values as string)).toEqual({ display_name: 'Display' });
    expect(JSON.parse(audits[0].new_values as string)).toEqual({ display_name: 'Renamed' });
  });

  it('rejects a field outside the allowlist', () => {
    const id = insertEntity();
    for (const field of ['id', 'metadata', 'created_at; DROP TABLE entities; --']) {
      expect(() => updateField({ table: 'entities', id, field, value: 'x' }, 'a')).toThrow(/not allowed/);
    }
  });

  it("value='NULL' sets SQL NULL and audit shows {field: null}", () => {
    const id = insertPendingTopic('before');
    updateField({ table: 'pending_topics', id, field: 'context', value: 'NULL' }, 'a');
    const row = getWritableDb().prepare(`SELECT context FROM pending_topics WHERE id = ?`).get(id) as {
      context: string | null;
    };
    expect(row.context).toBeNull();
    const audits = auditRows('pending_topics', String(id));
    expect(JSON.parse(audits[0].new_values as string)).toEqual({ context: null });
  });

  it('value=null (JS null) also sets SQL NULL', () => {
    const id = insertPendingTopic('x');
    updateField({ table: 'pending_topics', id, field: 'context', value: null }, 'a');
    const row = getWritableDb().prepare(`SELECT context FROM pending_topics WHERE id = ?`).get(id) as {
      context: string | null;
    };
    expect(row.context).toBeNull();
  });

  it('updates a table that has no timestamp column without throwing', () => {
    const db = getWritableDb();
    const id = insertPendingTopic();
    expect(() => updateField({ table: 'pending_topics', id, field: 'topic', value: 'y' }, 'a')).not.toThrow();
    const row = db.prepare(`SELECT topic FROM pending_topics WHERE id = ?`).get(id) as { topic: string };
    expect(row.topic).toBe('y');
  });

  it('rejects non-positive id', () => {
    expect(() => updateField({ table: 'entities', id: 0, field: 'display_name', value: 'x' }, 'a')).toThrow(
      /positive integer/,
    );
  });

  it('ALLOWED_FIELDS sets are immutable in the test sense (used by code path)', () => {
    expect(ALLOWED_FIELDS.entities.has('display_name')).toBe(true);
    expect(ALLOWED_FIELDS.entities.has('metadata')).toBe(false);
    expect(ALLOWED_FIELDS.fragments.has('processed')).toBe(false);
  });

  describe('fragments source-flags', () => {
    it('is not source_type — that field is frozen and unreachable via update-fragment', () => {
      expect(ALLOWED_FIELDS.fragments.has('source_type')).toBe(false);
      expect(ALLOWED_FIELDS.fragments.has('is_self')).toBe(true);
      expect(ALLOWED_FIELDS.fragments.has('is_hearsay')).toBe(true);
      expect(ALLOWED_FIELDS.fragments.has('is_archival')).toBe(true);
      expect(ALLOWED_FIELDS.fragments.has('is_ai_generated')).toBe(true);
      const id = insertFragment();
      for (const field of ['source_type', 'processed']) {
        expect(() => updateField({ table: 'fragments', id, field, value: '1' }, 'a')).toThrow(/not allowed/);
      }
    });

    it('sets a flag to 1/0 and accepts true/false case-insensitively', () => {
      const id = insertFragment();
      updateField({ table: 'fragments', id, field: 'is_hearsay', value: '1' }, 'a');
      let row = getWritableDb().prepare(`SELECT is_hearsay FROM fragments WHERE id = ?`).get(id) as {
        is_hearsay: number;
      };
      expect(row.is_hearsay).toBe(1);

      updateField({ table: 'fragments', id, field: 'is_hearsay', value: 'FALSE' }, 'a');
      row = getWritableDb().prepare(`SELECT is_hearsay FROM fragments WHERE id = ?`).get(id) as { is_hearsay: number };
      expect(row.is_hearsay).toBe(0);
    });

    it('rejects a topic word instead of 0/1/true/false (incident-class regression)', () => {
      const id = insertFragment();
      for (const badValue of ['food', 'phd', 'social']) {
        expect(() => updateField({ table: 'fragments', id, field: 'is_hearsay', value: badValue }, 'a')).toThrow(
          /must be/,
        );
      }
      expect(() => updateField({ table: 'fragments', id, field: 'is_hearsay', value: 'NULL' }, 'a')).not.toThrow();
    });
  });
});

describe('deleteEntity', () => {
  it('deletes an entity nothing refers to and writes one audit row with its snapshot', () => {
    const ent = insertEntity({ canonicalName: 'target' });

    deleteEntity({ id: ent }, 'a');

    expect(rowExists('entities', 'id = ?', [ent])).toBe(false);
    const audits = auditRows('entities', String(ent));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('DELETE');
    expect(String(audits[0]!.old_values)).toContain('target');
  });

  it('refuses an entity a statement names, retracted or not', () => {
    const ent = insertEntity({ canonicalName: 'target' });
    const statement = insertStatement({ subject: ent });
    getWritableDb().prepare(`UPDATE statements SET retracted_at = '2026-02-01' WHERE id = ?`).run(statement);

    expect(() => deleteEntity({ id: ent }, 'a')).toThrow(new RegExp(`not allowed.*statements ${statement}`, 's'));
    expect(rowExists('entities', 'id = ?', [ent])).toBe(true);
  });

  it('refuses an occurrence that is part of, or contains, another occurrence', () => {
    const trip = insertEntity({ canonicalName: 'trip', type: 'occurrence' });
    const day = insertEntity({ canonicalName: 'day', type: 'occurrence' });
    getWritableDb()
      .prepare(
        `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES (?, ?, 'test', '2026-01-01')`,
      )
      .run(day, trip);

    for (const id of [trip, day]) {
      expect(() => deleteEntity({ id }, 'a')).toThrow(/set-occurrence-parent/);
      expect(rowExists('entities', 'id = ?', [id])).toBe(true);
    }
  });

  it('throws when missing', () => {
    expect(() => deleteEntity({ id: 9999 }, 'a')).toThrow(/entity#9999 not found/);
  });
});

describe('deleteFragment', () => {
  it('deletes a fragment nothing refers to and writes one audit row', () => {
    const frag = insertFragment();

    deleteFragment({ id: frag }, 'a');

    expect(rowExists('fragments', 'id = ?', [frag])).toBe(false);
    expect(auditRows('fragments', String(frag))).toHaveLength(1);
  });

  it('deletes an archival fragment together with its auto-stub source_document', () => {
    const frag = addFragment({ rawText: 'pasted article body', isArchival: true }, 'a');
    expect(rowExists('source_documents', 'source_fragment_id = ?', [frag.id])).toBe(true);

    deleteFragment({ id: frag.id }, 'a');

    expect(rowExists('fragments', 'id = ?', [frag.id])).toBe(false);
    expect(rowExists('source_documents', 'source_fragment_id = ?', [frag.id])).toBe(false);
    const stubAudit = auditRows('source_documents').filter((r) => r.action === 'DELETE');
    expect(stubAudit).toHaveLength(1);
    expect(String(stubAudit[0]!.old_values)).toContain('pasted article body');
  });

  it('keeps a source document that points at other records and so is not a stub', () => {
    const frag = addFragment({ rawText: 'pasted article body', isArchival: true }, 'a');
    getWritableDb()
      .prepare(`UPDATE source_documents SET related_targets = ? WHERE source_fragment_id = ?`)
      .run(JSON.stringify([{ type: 'day', date: '2026-02-01', legacy_event_id: 7 }]), frag.id);

    expect(() => deleteFragment({ id: frag.id }, 'a')).toThrow(/not allowed.*source_documents/s);
    expect(rowExists('fragments', 'id = ?', [frag.id])).toBe(true);
    expect(rowExists('source_documents', 'source_fragment_id = ?', [frag.id])).toBe(true);
  });

  it('refuses with a named blocker instead of a bare foreign-key failure', () => {
    const frag = insertFragment();
    insertStatement({ fragment: frag });

    expect(() => deleteFragment({ id: frag }, 'a')).toThrow(/not allowed.*statements#\d+\.fragment_id/s);
    expect(rowExists('fragments', 'id = ?', [frag])).toBe(true);
  });
});

describe('UPDATES_DELETES_OPS dispatch', () => {
  it('routes update-entity via argv', () => {
    const id = insertEntity();
    const r = UPDATES_DELETES_OPS['update-entity']([String(id), 'display_name', 'new'], 'actor');
    expect(r.message).toContain(`Updated entities#${id}`);
  });

  it('routes delete-entity via argv', () => {
    const id = insertEntity();
    const r = UPDATES_DELETES_OPS['delete-entity']([String(id)], 'actor');
    expect(r.message).toContain(`Entity#${id} deleted`);
  });

  it('throws when required argv is missing', () => {
    expect(() => UPDATES_DELETES_OPS['update-entity']([], 'a')).toThrow(/id required/);
  });
});
