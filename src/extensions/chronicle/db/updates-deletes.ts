import type { Database } from 'better-sqlite3';

import { jval, snapshotById, writeAudit } from './audit.js';
import { getWritableDb } from './connection.js';
import { argvAt, assertBooleanFlagValue, nowIso, parseStringArray, requirePositiveInteger } from './helpers.js';
import { assertNotNegated, insertNegationInTxn } from './negations.js';
import { normalizeRelatedTargets } from './occurrences.js';
import { columnRule, normalizeColumnValue } from './write-contract.js';

export const ALLOWED_FIELDS = {
  entities: new Set(['type', 'canonical_name', 'display_name', 'aliases']),
  fragments: new Set(['is_self', 'is_hearsay', 'is_archival', 'is_ai_generated']),
  pending_topics: new Set(['topic', 'context', 'status', 'priority', 'related_entity_ids', 'related_targets']),
  source_documents: new Set([
    'title',
    'author',
    'publication',
    'original_date',
    'document_type',
    'raw_content',
    'summary',
    'url',
    'related_entity_ids',
    'metadata',
  ]),
} as const satisfies Record<string, ReadonlySet<string>>;

export type UpdatableTable = keyof typeof ALLOWED_FIELDS;

const FRAGMENT_FLAG_FIELDS: ReadonlySet<string> = new Set(['is_self', 'is_hearsay', 'is_archival', 'is_ai_generated']);

const tableInfoCache = new WeakMap<Database, Map<string, Set<string>>>();

function columnSet(db: Database, table: string): Set<string> {
  let perDb = tableInfoCache.get(db);
  if (perDb === undefined) {
    perDb = new Map();
    tableInfoCache.set(db, perDb);
  }
  const hit = perDb.get(table);
  if (hit !== undefined) return hit;
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const set = new Set(rows.map((r) => r.name));
  perDb.set(table, set);
  return set;
}

export interface UpdateFieldInput {
  table: UpdatableTable;
  id: number;
  field: string;
  value: string | null;
  reason?: string;
}

export interface UpdateFieldResult {
  message: string;
}

export function updateField(input: UpdateFieldInput, actor: string): UpdateFieldResult {
  const allowed = ALLOWED_FIELDS[input.table];
  if (allowed === undefined) {
    throw new Error(`unknown table '${input.table}'`);
  }
  if (!allowed.has(input.field)) {
    throw new Error(`field '${input.field}' not allowed for ${input.table} (allowed: ${[...allowed].join(' ')})`);
  }
  const id = requirePositiveInteger('id', input.id);
  const reason = input.reason ?? `update-${input.table}`;

  let setNull = input.value === null || input.value === 'NULL';

  const isFragmentFlagField = input.table === 'fragments' && FRAGMENT_FLAG_FIELDS.has(input.field);
  if (isFragmentFlagField && !setNull) {
    input = { ...input, value: assertBooleanFlagValue(input.field, input.value ?? '') };
  }
  if (columnRule(input.table, input.field)) {
    const normalized = normalizeColumnValue(input.table, input.field, setNull ? null : input.value);
    if (normalized === null) {
      input = { ...input, value: 'NULL' };
      setNull = true;
    } else {
      input = { ...input, value: normalized };
    }
  }

  const db = getWritableDb();
  if (input.table === 'pending_topics' && input.field === 'related_targets') {
    input = { ...input, value: JSON.stringify(normalizeRelatedTargets(setNull ? null : input.value, db)) };
    setNull = false;
  }
  const cols = columnSet(db, input.table);
  const hasUpdatedAt = cols.has('updated_at');
  const hasLastUpdated = cols.has('last_updated');

  const txn = db.transaction((): UpdateFieldResult => {
    if (
      input.table === 'entities' &&
      !setNull &&
      (input.field === 'canonical_name' || input.field === 'display_name' || input.field === 'aliases')
    ) {
      const candidates = input.field === 'aliases' ? parseStringArray(input.value) : [input.value];
      assertNotNegated(db, 'update-entity', candidates);
    }

    const oldRow = db.prepare(`SELECT ${input.field} AS v FROM ${input.table} WHERE id = $id`).get({ id }) as
      { v: unknown } | undefined;
    const oldVal = oldRow === undefined ? null : oldRow.v === null ? null : String(oldRow.v);

    if (setNull) {
      db.prepare(`UPDATE ${input.table} SET ${input.field} = NULL WHERE id = $id`).run({ id });
    } else {
      db.prepare(`UPDATE ${input.table} SET ${input.field} = $value WHERE id = $id`).run({
        id,
        value: input.value,
      });
    }

    const ts = nowIso();
    if (hasUpdatedAt) {
      db.prepare(`UPDATE ${input.table} SET updated_at = $ts WHERE id = $id`).run({ ts, id });
    }
    if (hasLastUpdated) {
      db.prepare(`UPDATE ${input.table} SET last_updated = $ts WHERE id = $id`).run({ ts, id });
    }

    const newVal = setNull ? null : input.value;
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: input.table,
      rowId: String(id),
      reason,
      oldValues: JSON.stringify({ [input.field]: jval(oldVal) }),
      newValues: JSON.stringify({ [input.field]: jval(newVal) }),
    });

    return { message: `Updated ${input.table}#${id}: ${input.field} = ${setNull ? 'NULL' : input.value}` };
  });

  return txn();
}

export interface DeleteByIdInput {
  id: number;
  reason?: string;
}

export interface DeleteResult {
  message: string;
}

export interface DeleteEntityInput extends DeleteByIdInput {
  negate?: boolean;
}

export function deleteEntity(input: DeleteEntityInput, actor: string): DeleteResult {
  const id = requirePositiveInteger('id', input.id);
  const reason = input.reason ?? 'delete-entity';

  const db = getWritableDb();
  const txn = db.transaction((): DeleteResult => {
    const oldSnapshot = snapshotById(db, 'entities', id);
    if (oldSnapshot === null) {
      throw new Error(`entity#${id} not found`);
    }

    const statementRefs = db
      .prepare(
        `SELECT id FROM statements WHERE $id IN (subject_id, object_id, holder_id, occurrence_id) ORDER BY id LIMIT 5`,
      )
      .all({ id }) as Array<{ id: number }>;
    if (statementRefs.length > 0) {
      throw new Error(
        `delete-entity is not allowed for entity#${id}: statements ${statementRefs.map((r) => r.id).join(', ')} name it. ` +
          `Merge it into the entity it really is; retracted statements still name it as history.`,
      );
    }

    const inOccurrences = db
      .prepare('SELECT 1 FROM occurrence_parents WHERE $id IN (occurrence_id, parent_id) LIMIT 1')
      .get({ id });
    if (inOccurrences) {
      throw new Error(
        `delete-entity is not allowed for entity#${id}: it is part of, or contains, another occurrence. ` +
          `Take it out with set-occurrence-parent first.`,
      );
    }

    let negationNote = '';
    if (input.negate === true) {
      const old = JSON.parse(oldSnapshot) as { canonical_name: string; aliases: string | null };
      const negation = insertNegationInTxn(
        db,
        {
          name: old.canonical_name,
          variants: old.aliases,
          reason,
          sourceEntityId: id,
        },
        actor,
      );
      negationNote = `; negation#${negation.id} active`;
    }

    db.prepare(`DELETE FROM entities WHERE id = $id`).run({ id });
    writeAudit(db, actor, {
      action: 'DELETE',
      tableName: 'entities',
      rowId: String(id),
      reason,
      oldValues: oldSnapshot,
      newValues: null,
    });

    return { message: `Entity#${id} deleted${negationNote}` };
  });

  return txn();
}

const FRAGMENT_REFERRERS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['source_documents', 'source_fragment_id'],
  ['pending_topics', 'source_fragment_id'],
  ['pending_topics', 'resolution_fragment_id'],
  ['clarification_requests', 'resolution_fragment_id'],
  ['statements', 'fragment_id'],
  ['draft_versions', 'fragment_id'],
  ['draft_versions', 'previous_fragment_id'],
];

export function deleteFragment(input: DeleteByIdInput, actor: string): DeleteResult {
  const id = requirePositiveInteger('id', input.id);
  const reason = input.reason ?? 'delete-fragment';

  const db = getWritableDb();
  const txn = db.transaction((): DeleteResult => {
    const oldSnapshot = snapshotById(db, 'fragments', id);
    if (oldSnapshot === null) {
      throw new Error(`fragment#${id} not found`);
    }

    const stubs = db
      .prepare(
        `SELECT id FROM source_documents
          WHERE source_fragment_id = $id AND document_type = 'other'
            AND title IS NULL AND author IS NULL AND publication IS NULL AND original_date IS NULL
            AND summary IS NULL AND url IS NULL AND related_entity_ids IS NULL AND metadata IS NULL
            AND COALESCE(related_targets, '[]') = '[]'`,
      )
      .all({ id }) as Array<{ id: number }>;
    for (const row of stubs) {
      writeAudit(db, actor, {
        action: 'DELETE',
        tableName: 'source_documents',
        rowId: String(row.id),
        reason: `cascade from delete-fragment#${id}`,
        oldValues: snapshotById(db, 'source_documents', row.id),
      });
      db.prepare(`DELETE FROM source_documents WHERE id = $sid`).run({ sid: row.id });
    }

    const blockers: string[] = [];
    for (const [table, column] of FRAGMENT_REFERRERS) {
      const hits = db
        .prepare(`SELECT rowid AS id FROM ${table} WHERE ${column} = $id ORDER BY rowid LIMIT 5`)
        .all({ id }) as Array<{ id: number }>;
      for (const hit of hits) blockers.push(`${table}#${hit.id}.${column}`);
    }
    if (blockers.length > 0) {
      throw new Error(
        `delete-fragment is not allowed for fragment#${id}: still referenced by ${blockers.join(', ')}. ` +
          `Delete or detach those rows first.`,
      );
    }

    db.prepare(`DELETE FROM fragments WHERE id = $id`).run({ id });
    writeAudit(db, actor, {
      action: 'DELETE',
      tableName: 'fragments',
      rowId: String(id),
      reason,
      oldValues: oldSnapshot,
      newValues: null,
    });
    return { message: `Fragment#${id} deleted` };
  });

  return txn();
}

export type UpdatesDeletesOp = (argv: string[], actor: string) => { message: string };

function buildUpdateOp(table: UpdatableTable, defaultReason: string): UpdatesDeletesOp {
  return (argv, actor) => {
    const idStr = argvAt(argv, 0, 'id');
    const field = argvAt(argv, 1, 'field');
    const value = argvAt(argv, 2, 'value');
    const reason = argv[3] || defaultReason;
    return updateField({ table, id: Number(idStr), field, value, reason }, actor);
  };
}

export const UPDATES_DELETES_OPS: Record<string, UpdatesDeletesOp> = {
  'update-entity': buildUpdateOp('entities', 'update-entity'),
  'update-fragment': buildUpdateOp('fragments', 'update-fragment'),
  'update-pending-topic': buildUpdateOp('pending_topics', 'update-pending-topic'),
  'update-source-document': buildUpdateOp('source_documents', 'update-source-document'),
  'delete-entity': (argv, actor) => {
    const negateArg = argv[2];
    if (negateArg !== undefined && negateArg !== '' && negateArg !== 'negate') {
      throw new Error(`delete-entity: argument 3 must be the literal 'negate' (invalid: ${negateArg})`);
    }
    return deleteEntity(
      { id: Number(argvAt(argv, 0, 'id')), reason: argv[1] || undefined, negate: negateArg === 'negate' },
      actor,
    );
  },
  'delete-fragment': (argv, actor) =>
    deleteFragment({ id: Number(argvAt(argv, 0, 'id')), reason: argv[1] || undefined }, actor),
};
