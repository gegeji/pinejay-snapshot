import type { Database } from 'better-sqlite3';

import { writeAudit } from './audit.js';
import { applyRowFingerprintSchema } from './row-fingerprints.js';
import { applyStatementFingerprintSchema } from './statement-fingerprints.js';
import type { RelatedTarget } from './occurrences.js';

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
] as const;

const LEGACY_SEARCH_INDEXES = ['observations_fts', 'entities_fts', 'fragments_fts'] as const;

const LEGACY_TRIGGERS = [
  'entities_ai',
  'entities_au',
  'entities_ad',
  'fragments_ai',
  'fragments_au',
  'fragments_ad',
  'observations_ai',
  'observations_au',
  'observations_ad',
  'trg_observations_family_insert',
  'trg_observations_family_update',
] as const;

const LEGACY_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['clarification_requests', 'related_event_ids'],
  ['pending_topics', 'related_event_ids'],
  ['source_documents', 'related_event_ids'],
  ['fragments', 'processed'],
  ['fragments', 'source_type'],
  ['entities', 'metadata'],
];

const REFERENCE_TABLES = ['clarification_requests', 'pending_topics', 'source_documents'] as const;

const MIGRATION_ACTOR = 'host-migrate';

interface MapRow {
  target_type: 'occurrence' | 'entity' | 'day' | 'none';
  target_id: number | null;
  target_date: string | null;
  note: string | null;
}

function tableExists(db: Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table','view')`).get(name) !== undefined;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

function idList(raw: unknown): number[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  } catch {
    return [];
  }
}

function targetList(raw: unknown): RelatedTarget[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RelatedTarget[]) : [];
  } catch {
    return [];
  }
}

function liveEntity(db: Database, id: number): number {
  let current = id;
  for (let hop = 0; hop < 20; hop++) {
    const row = db.prepare(`SELECT merged_into FROM entities WHERE id = ?`).get(current) as
      { merged_into: number | null } | undefined;
    if (!row || row.merged_into === null) return current;
    current = row.merged_into;
  }
  return current;
}

function targetsForEvent(db: Database, eventId: number): RelatedTarget[] {
  const rows = db
    .prepare(`SELECT target_type, target_id, target_date, note FROM legacy_event_map WHERE event_id = ? ORDER BY id`)
    .all(eventId) as MapRow[];
  if (rows.length === 0) return [{ type: 'none', note: `旧事件 #${eventId} 已不存在`, legacy_event_id: eventId }];
  return rows.map((r): RelatedTarget => {
    if (r.target_type === 'day') return { type: 'day', date: r.target_date!, legacy_event_id: eventId };
    if (r.target_type === 'none') return { type: 'none', note: r.note ?? '', legacy_event_id: eventId };
    return { type: r.target_type, id: liveEntity(db, r.target_id!), legacy_event_id: eventId };
  });
}

const targetKey = (t: RelatedTarget): string => {
  const at = t.type === 'day' ? t.date : t.type === 'none' ? t.note : String(t.id);
  return `${t.type}:${at}:${t.legacy_event_id ?? ''}`;
};

function keepEventTitles(db: Database, now: string): number {
  db.prepare(
    `UPDATE legacy_event_map
        SET title = (SELECT e.title FROM events e WHERE e.id = legacy_event_map.event_id),
            event_date = (SELECT COALESCE(e.date_start, e.date_text) FROM events e WHERE e.id = legacy_event_map.event_id)
      WHERE title IS NULL`,
  ).run();
  const unmapped = db
    .prepare(
      `SELECT id, title, COALESCE(date_start, date_text) AS event_date FROM events
        WHERE id NOT IN (SELECT event_id FROM legacy_event_map) ORDER BY id`,
    )
    .all() as Array<{ id: number; title: string; event_date: string | null }>;
  const insert = db.prepare(
    `INSERT INTO legacy_event_map (event_id, target_type, target_id, target_date, note, created_by, created_at, title, event_date)
     VALUES (?, 'none', NULL, NULL, '旧事件表删除时没有去向', ?, ?, ?, ?)`,
  );
  for (const e of unmapped) insert.run(e.id, MIGRATION_ACTOR, now, e.title, e.event_date);
  return unmapped.length;
}

function moveEventReferences(
  db: Database,
  table: (typeof REFERENCE_TABLES)[number],
): { rows: number; unmatched: number } {
  if (!hasColumn(db, table, 'related_event_ids')) return { rows: 0, unmatched: 0 };
  const rows = db
    .prepare(
      `SELECT id, related_event_ids, related_targets FROM ${table}
        WHERE related_event_ids IS NOT NULL AND related_event_ids NOT IN ('', '[]', 'null')`,
    )
    .all() as Array<{ id: number; related_event_ids: string; related_targets: string | null }>;
  const update = db.prepare(`UPDATE ${table} SET related_targets = ? WHERE id = ?`);
  let unmatched = 0;
  let changed = 0;
  for (const row of rows) {
    const existing = targetList(row.related_targets);
    const covered = new Set(existing.map((t) => t.legacy_event_id).filter((id) => id !== undefined));
    const merged = [...existing];
    const seen = new Set(existing.map(targetKey));
    for (const eventId of idList(row.related_event_ids)) {
      if (covered.has(eventId)) continue;
      for (const target of targetsForEvent(db, eventId)) {
        if (target.type === 'none' && target.note.startsWith('旧事件 #')) unmatched++;
        if (seen.has(targetKey(target))) continue;
        seen.add(targetKey(target));
        merged.push(target);
      }
    }
    const next = JSON.stringify(merged);
    if (next === (row.related_targets ?? '[]')) continue;
    update.run(next, row.id);
    writeAudit(db, MIGRATION_ACTOR, {
      action: 'UPDATE',
      tableName: table,
      rowId: String(row.id),
      reason: 'legacy-event-references',
      oldValues: JSON.stringify({ related_event_ids: row.related_event_ids, related_targets: row.related_targets }),
      newValues: JSON.stringify({ related_targets: next }),
    });
    changed++;
  }
  return { rows: changed, unmatched };
}

function dropColumn(db: Database, table: string, column: string): boolean {
  if (!hasColumn(db, table, column)) return false;
  const indexes = db.prepare(`SELECT name FROM pragma_index_list(?) WHERE origin = 'c'`).all(table) as Array<{
    name: string;
  }>;
  for (const { name } of indexes) {
    const cols = db.prepare(`SELECT name FROM pragma_index_info(?)`).all(name) as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) db.exec(`DROP INDEX IF EXISTS ${name}`);
  }
  const triggers = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?`)
    .all(table) as Array<{ name: string; sql: string | null }>;
  for (const t of triggers) if ((t.sql ?? '').includes(column)) db.exec(`DROP TRIGGER IF EXISTS ${t.name}`);
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  return true;
}

export function removeLegacyFormat(db: Database, now: string): string[] {
  const applied: string[] = [];
  const hasEvents = tableExists(db, 'events');
  const hasLegacyColumns = LEGACY_COLUMNS.some(([table, column]) => hasColumn(db, table, column));
  const hasLegacyTables = [...LEGACY_TABLES, ...LEGACY_SEARCH_INDEXES].some((t) => tableExists(db, t));
  if (!hasEvents && !hasLegacyColumns && !hasLegacyTables) return applied;
  db.transaction(() => {
    if (hasEvents) {
      const kept = keepEventTitles(db, now);
      applied.push(`legacy_event_map titles (${kept} events without a target)`);
    }
    for (const table of REFERENCE_TABLES) {
      const moved = moveEventReferences(db, table);
      if (moved.rows > 0)
        applied.push(`${table} event references → related_targets (${moved.rows} rows, ${moved.unmatched} unmatched)`);
    }
    for (const name of LEGACY_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    for (const name of LEGACY_SEARCH_INDEXES) {
      if (tableExists(db, name)) {
        db.exec(`DROP TABLE ${name}`);
        applied.push(`drop ${name}`);
      }
    }
    for (const name of LEGACY_TABLES) {
      if (tableExists(db, name)) {
        db.exec(`DROP TABLE ${name}`);
        applied.push(`drop ${name}`);
      }
    }
    for (const [table, column] of LEGACY_COLUMNS) {
      if (dropColumn(db, table, column)) applied.push(`drop ${table}.${column}`);
    }
    applyRowFingerprintSchema(db);
    applyStatementFingerprintSchema(db);
  })();
  return applied;
}
