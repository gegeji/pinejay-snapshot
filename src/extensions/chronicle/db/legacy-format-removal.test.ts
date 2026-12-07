import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Database } from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { configureConnectionForTest, getWritableDb, _resetConnectionForTest } from './connection.js';
import { applyInitSchema, applyMigrations } from './schema.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';

const LEGACY_TABLES = [
  'event_relation_audit_items',
  'event_relation_audit_lease_batches',
  'event_relation_audit_state',
  'event_relation_discovery_state',
  'event_relation_pair_state',
  'event_relation_evidence',
  'event_relation_types',
  'event_relations',
  'event_entities',
  'fragment_events',
  'observations',
  'entity_relations',
  'journal_entries',
  'life_stages',
  'record_text_integrity_state',
  'events',
  'entities_fts',
  'observations_fts',
  'fragments_fts',
];

const LEGACY_COLUMNS: Array<[table: string, column: string]> = [
  ['clarification_requests', 'related_event_ids'],
  ['pending_topics', 'related_event_ids'],
  ['source_documents', 'related_event_ids'],
  ['fragments', 'processed'],
  ['fragments', 'source_type'],
  ['entities', 'metadata'],
];

const REFERENCE_TABLES = ['clarification_requests', 'pending_topics', 'source_documents'] as const;

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('legacy-format-'));
});

afterEach(() => teardownChronicleTestDb(testDir));

const db = (): Database => getWritableDb();

function tableNames(): string[] {
  return (
    db().prepare(`SELECT name FROM sqlite_master WHERE type IN ('table','view')`).all() as Array<{ name: string }>
  ).map((r) => r.name);
}

function columnNames(table: string): string[] {
  return (db().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

function makeLegacyDatabase(): void {
  const d = db();
  d.exec(`
    CREATE TABLE events (id INTEGER PRIMARY KEY, title TEXT NOT NULL, date_text TEXT, date_start TEXT);
    CREATE VIRTUAL TABLE entities_fts USING fts5(name);
    CREATE VIRTUAL TABLE fragments_fts USING fts5(body);
    CREATE VIRTUAL TABLE observations_fts USING fts5(body);
    CREATE TRIGGER entities_ai AFTER INSERT ON entities BEGIN
      INSERT INTO entities_fts(rowid, name) VALUES (new.id, new.display_name);
    END;
  `);
  for (const table of LEGACY_TABLES) {
    if (table === 'events' || table.endsWith('_fts')) continue;
    d.exec(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`);
  }
  for (const [table, column] of LEGACY_COLUMNS) d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
}

function addEntity(name: string, type = 'person', mergedInto: number | null = null): number {
  return Number(
    db()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, merged_into, first_mentioned, last_updated)
         VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01')`,
      )
      .run(type, name, name, mergedInto).lastInsertRowid,
  );
}

function mapEvent(
  eventId: number,
  target:
    { type: 'occurrence' | 'entity'; id: number } | { type: 'day'; date: string } | { type: 'none'; note: string },
  title: string | null = null,
): void {
  db()
    .prepare(
      `INSERT INTO legacy_event_map (event_id, target_type, target_id, target_date, note, created_by, created_at, title)
       VALUES (?, ?, ?, ?, ?, 'test', '2026-01-01T00:00:00Z', ?)`,
    )
    .run(
      eventId,
      target.type,
      'id' in target ? target.id : null,
      'date' in target ? target.date : null,
      'note' in target ? target.note : null,
      title,
    );
}

function addReferencingRow(
  table: (typeof REFERENCE_TABLES)[number],
  eventIds: number[],
  targets: unknown[] = [],
): number {
  const ids = JSON.stringify(eventIds);
  const related = JSON.stringify(targets);
  const insert = {
    clarification_requests: `INSERT INTO clarification_requests
        (request_type, risk_level, question, source_fragment_ids, status, created_at, related_event_ids, related_targets)
        VALUES ('date_conflict', 'low', 'q' || (SELECT COUNT(*) FROM clarification_requests), '[]', 'open', '2026-01-01T00:00:00Z', ?, ?)`,
    pending_topics: `INSERT INTO pending_topics (topic, created_at, related_event_ids, related_targets)
        VALUES ('t', '2026-01-01T00:00:00Z', ?, ?)`,
    source_documents: `INSERT INTO source_documents (document_type, raw_content, created_at, related_event_ids, related_targets)
        VALUES ('other', 'x', '2026-01-01T00:00:00Z', ?, ?)`,
  }[table];
  return Number(db().prepare(insert).run(ids, related).lastInsertRowid);
}

function targetsOf(table: (typeof REFERENCE_TABLES)[number], id: number): unknown {
  const row = db().prepare(`SELECT related_targets FROM ${table} WHERE id = ?`).get(id) as { related_targets: string };
  return JSON.parse(row.related_targets);
}

const legacyAudits = (): Array<Record<string, unknown>> =>
  db().prepare(`SELECT * FROM audit_log WHERE reason = 'legacy-event-references' ORDER BY id`).all() as Array<
    Record<string, unknown>
  >;

describe('old event titles', () => {
  it('copies titles and dates into legacy_event_map and gives an unmapped event one row without a target', () => {
    makeLegacyDatabase();
    const occurrence = addEntity('晚餐（2026-01-01）', 'occurrence');
    db().exec(`INSERT INTO events (id, title, date_start, date_text) VALUES
      (1, '晚餐', '2026-01-01', '元旦'),
      (2, '没有去向的事', NULL, '春天')`);
    mapEvent(1, { type: 'occurrence', id: occurrence });

    applyMigrations(db());

    const rows = db()
      .prepare(`SELECT event_id, target_type, target_id, title, event_date FROM legacy_event_map ORDER BY event_id, id`)
      .all();
    expect(rows).toEqual([
      { event_id: 1, target_type: 'occurrence', target_id: occurrence, title: '晚餐', event_date: '2026-01-01' },
      { event_id: 2, target_type: 'none', target_id: null, title: '没有去向的事', event_date: '春天' },
    ]);
  });
});

describe('old event references', () => {
  it.each(REFERENCE_TABLES)('turns related_event_ids on %s into related_targets with legacy_event_id', (table) => {
    makeLegacyDatabase();
    const occurrence = addEntity('聚会（2026-02-01）', 'occurrence');
    const person = addEntity('甲');
    mapEvent(1, { type: 'occurrence', id: occurrence });
    mapEvent(2, { type: 'entity', id: person });
    mapEvent(3, { type: 'day', date: '2026-02-02' });
    mapEvent(4, { type: 'none', note: '没有对应的记录' });
    const row = addReferencingRow(table, [1, 2, 3, 4]);

    applyMigrations(db());

    expect(targetsOf(table, row)).toEqual([
      { type: 'occurrence', id: occurrence, legacy_event_id: 1 },
      { type: 'entity', id: person, legacy_event_id: 2 },
      { type: 'day', date: '2026-02-02', legacy_event_id: 3 },
      { type: 'none', note: '没有对应的记录', legacy_event_id: 4 },
    ]);
  });

  it('follows an entity that was merged away to the entity it was merged into', () => {
    makeLegacyDatabase();
    const kept = addEntity('乙');
    const merged = addEntity('乙（重复）', 'person', kept);
    mapEvent(1, { type: 'entity', id: merged });
    const row = addReferencingRow('clarification_requests', [1]);

    applyMigrations(db());

    expect(targetsOf('clarification_requests', row)).toEqual([{ type: 'entity', id: kept, legacy_event_id: 1 }]);
  });

  it('turns an event id with no mapping into a none target that carries a note', () => {
    makeLegacyDatabase();
    const row = addReferencingRow('pending_topics', [77]);

    applyMigrations(db());

    expect(targetsOf('pending_topics', row)).toEqual([
      { type: 'none', note: '旧事件 #77 已不存在', legacy_event_id: 77 },
    ]);
  });

  it('keeps the targets a row already has and every old event id once, even when two share a target', () => {
    makeLegacyDatabase();
    const occurrence = addEntity('聚会（2026-02-01）', 'occurrence');
    const person = addEntity('甲');
    mapEvent(1, { type: 'occurrence', id: occurrence });
    mapEvent(2, { type: 'entity', id: person });
    mapEvent(3, { type: 'entity', id: person });
    const row = addReferencingRow(
      'clarification_requests',
      [1, 2, 3, 3],
      [
        { type: 'entity', id: person },
        { type: 'occurrence', id: occurrence, legacy_event_id: 1 },
      ],
    );

    applyMigrations(db());

    expect(targetsOf('clarification_requests', row)).toEqual([
      { type: 'entity', id: person },
      { type: 'occurrence', id: occurrence, legacy_event_id: 1 },
      { type: 'entity', id: person, legacy_event_id: 2 },
      { type: 'entity', id: person, legacy_event_id: 3 },
    ]);
  });

  it('writes one audit row for each row it changed and none for a row it left alone', () => {
    makeLegacyDatabase();
    const person = addEntity('甲');
    mapEvent(1, { type: 'entity', id: person });
    const changed = REFERENCE_TABLES.map((table) => ({ table, id: addReferencingRow(table, [1]) }));
    addReferencingRow('clarification_requests', [], []);
    addReferencingRow('pending_topics', [1], [{ type: 'entity', id: person, legacy_event_id: 1 }]);

    applyMigrations(db());

    const audits = legacyAudits();
    expect(audits.map((a) => [a.table_name, a.row_id])).toEqual(changed.map((c) => [c.table, String(c.id)]));
    expect(audits.every((a) => a.actor === 'host-migrate' && a.action === 'UPDATE')).toBe(true);
    expect(JSON.parse(String(audits[0]!.old_values))).toEqual({ related_event_ids: '[1]', related_targets: '[]' });
    expect(JSON.parse(String(audits[0]!.new_values))).toEqual({
      related_targets: JSON.stringify([{ type: 'entity', id: person, legacy_event_id: 1 }]),
    });
  });
});

describe('dropping the old structures', () => {
  it('removes the old tables, search indexes and columns', () => {
    makeLegacyDatabase();
    expect(tableNames()).toEqual(expect.arrayContaining(LEGACY_TABLES));

    const { applied } = applyMigrations(db());

    expect(tableNames().filter((name) => LEGACY_TABLES.includes(name))).toEqual([]);
    for (const [table, column] of LEGACY_COLUMNS) expect(columnNames(table)).not.toContain(column);
    expect(applied).toEqual(expect.arrayContaining(['drop events', 'drop entities.metadata']));
    expect(db().prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'entities_ai'`).get()).toBe(
      undefined,
    );
  });

  it('drops a column even when a trigger still names it', () => {
    makeLegacyDatabase();
    db().exec(`
      CREATE TRIGGER keeps_metadata AFTER UPDATE ON entities
      WHEN NEW.metadata IS NOT NULL
      BEGIN SELECT 1; END;
    `);

    expect(() => applyMigrations(db())).not.toThrow();

    expect(columnNames('entities')).not.toContain('metadata');
    expect(db().prepare(`SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'keeps_metadata'`).get()).toBe(
      undefined,
    );
    expect(() => db().prepare(`UPDATE entities SET last_updated = '2026-02-01' WHERE id = 1`).run()).not.toThrow();
  });

  it('does nothing when it runs again', () => {
    makeLegacyDatabase();
    mapEvent(1, { type: 'none', note: 'x' });
    addReferencingRow('clarification_requests', [1]);
    applyMigrations(db());
    const count = (sql: string) => (db().prepare(sql).get() as { n: number }).n;
    const before = {
      audits: count(`SELECT COUNT(*) AS n FROM audit_log`),
      map: count(`SELECT COUNT(*) AS n FROM legacy_event_map`),
    };

    const { applied } = applyMigrations(db());

    expect(applied.filter((step) => /^(drop|legacy_event_map|.*references)/.test(step))).toEqual([]);
    expect(count(`SELECT COUNT(*) AS n FROM audit_log`)).toBe(before.audits);
    expect(count(`SELECT COUNT(*) AS n FROM legacy_event_map`)).toBe(before.map);
  });
});

describe('a fresh install', () => {
  it('has none of the old tables or columns after the initial schema and the migrations', () => {
    teardownChronicleTestDb(testDir);
    const dir = mkdtempSync(join(tmpdir(), 'legacy-format-fresh-'));
    try {
      configureConnectionForTest({ dbPath: join(dir, 'chronicle.db') });
      const fresh = getWritableDb();
      applyInitSchema(fresh);
      const { applied } = applyMigrations(fresh);

      expect(tableNames().filter((name) => LEGACY_TABLES.includes(name))).toEqual([]);
      for (const [table, column] of LEGACY_COLUMNS) expect(columnNames(table)).not.toContain(column);
      expect(applied.filter((step) => step.startsWith('drop '))).toEqual([]);
    } finally {
      _resetConnectionForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
