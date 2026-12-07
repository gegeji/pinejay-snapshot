import type { Database } from 'better-sqlite3';

import { snapshotById, writeAudit } from './audit.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { argvAt, nowIso, nullableJsonText, parseStringArray, requirePositiveInteger } from './helpers.js';
import type { QueryTable } from './types.js';

export function normalizeNegationName(s: string): string {
  return s.trim().replace(/\s+/g, '');
}

export interface ActiveNegation {
  id: number;
  name: string;
  variants: string[];
  reason: string;
}

export function loadActiveNegations(db: Database): ActiveNegation[] {
  let rows: Array<{ id: number; name: string; variants: string | null; reason: string }>;
  try {
    rows = db
      .prepare(`SELECT id, name, variants, reason FROM entity_negations WHERE removed_at IS NULL`)
      .all() as typeof rows;
  } catch {
    return [];
  }
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    variants: parseStringArray(r.variants),
    reason: r.reason,
  }));
}

export interface NegationHit {
  negation: ActiveNegation;
  matched: string;
}

export function findActiveNegationFor(db: Database, candidates: Array<string | null | undefined>): NegationHit | null {
  const names = candidates.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
  if (names.length === 0) return null;
  const negations = loadActiveNegations(db);
  if (negations.length === 0) return null;

  for (const candidate of names) {
    const norm = normalizeNegationName(candidate);
    if (!norm) continue;
    for (const n of negations) {
      if (normalizeNegationName(n.name) === norm) return { negation: n, matched: candidate };
      for (const v of n.variants) {
        if (normalizeNegationName(v) === norm) return { negation: n, matched: candidate };
      }
    }
  }
  return null;
}

export function assertNotNegated(db: Database, opLabel: string, candidates: Array<string | null | undefined>): void {
  const hit = findActiveNegationFor(db, candidates);
  if (hit === null) return;
  throw new Error(
    `${opLabel} not allowed: name "${hit.matched}" matches active entity negation #${hit.negation.id} ` +
      `(reason: ${hit.negation.reason}). 该名字已被用户确认为非真实实体/识别错误，不能再创建或改名为它；` +
      `如确为另一个真实实体，先执行 remove-entity-negation ${hit.negation.id} <说明>。`,
  );
}

export interface AddEntityNegationInput {
  name: string;
  variants?: string | null;
  reason: string;
  sourceEntityId?: number | null;
}

export interface AddEntityNegationResult {
  id: number;
  message: string;
}

export function insertNegationInTxn(
  db: Database,
  input: AddEntityNegationInput,
  actor: string,
): AddEntityNegationResult {
  const existing = findActiveNegationFor(db, [input.name]);
  if (existing !== null) {
    return {
      id: existing.negation.id,
      message: `Entity negation already active for "${input.name}" (id=${existing.negation.id})`,
    };
  }
  const info = db
    .prepare(
      `INSERT INTO entity_negations (name, variants, reason, source_entity_id, created_at)
       VALUES ($name, $variants, $reason, $source_entity_id, $ts)`,
    )
    .run({
      name: input.name,
      variants: nullableJsonText(input.variants ?? null),
      reason: input.reason,
      source_entity_id: input.sourceEntityId ?? null,
      ts: nowIso(),
    });
  const id = Number(info.lastInsertRowid);
  writeAudit(db, actor, {
    action: 'INSERT',
    tableName: 'entity_negations',
    rowId: String(id),
    reason: 'add-entity-negation',
    newValues: snapshotById(db, 'entity_negations', id),
  });
  return { id, message: `Entity negation added: "${input.name}" (id=${id})` };
}

export function addEntityNegation(input: AddEntityNegationInput, actor: string): AddEntityNegationResult {
  if (!input.name || !input.name.trim()) throw new Error('name required');
  if (!input.reason || !input.reason.trim()) throw new Error('reason required');
  const db = getWritableDb();
  return db.transaction(() => insertNegationInTxn(db, input, actor))();
}

export interface RemoveEntityNegationInput {
  id: number;
  reason: string;
}

export function removeEntityNegation(input: RemoveEntityNegationInput, actor: string): { message: string } {
  const id = requirePositiveInteger('id', input.id);
  if (!input.reason || !input.reason.trim()) throw new Error('reason required');

  const db = getWritableDb();
  return db.transaction(() => {
    const oldSnapshot = snapshotById(db, 'entity_negations', id);
    if (oldSnapshot === null) throw new Error(`entity_negation#${id} not found`);
    const row = JSON.parse(oldSnapshot) as { removed_at: string | null };
    if (row.removed_at !== null) throw new Error(`entity_negation#${id} already removed (invalid)`);

    db.prepare(`UPDATE entity_negations SET removed_at = $ts, removed_reason = $reason WHERE id = $id`).run({
      ts: nowIso(),
      reason: input.reason,
      id,
    });
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'entity_negations',
      rowId: String(id),
      reason: 'remove-entity-negation',
      oldValues: oldSnapshot,
      newValues: snapshotById(db, 'entity_negations', id),
    });
    return { message: `Entity negation #${id} removed (soft)` };
  })();
}

export const NEGATIONS_OPS = {
  'add-entity-negation': (argv: string[], actor: string): { message: string } => {
    const result = addEntityNegation(
      {
        name: argvAt(argv, 0, 'name'),
        variants: nullableJsonText(argv[1] ?? null),
        reason: argvAt(argv, 2, 'reason'),
        sourceEntityId: argv[3] ? requirePositiveInteger('source_entity_id', argv[3]) : null,
      },
      actor,
    );
    return { message: result.message };
  },
  'remove-entity-negation': (argv: string[], actor: string): { message: string } =>
    removeEntityNegation({ id: Number(argvAt(argv, 0, 'id')), reason: argvAt(argv, 1, 'reason') }, actor),
} as const;

export const NEGATIONS_QUERY_OPS = {
  'query-entity-negations': (argv: string[]): QueryTable => {
    const all = argv[0] === '--all';
    const db = getReadonlyDb();
    const columns = ['id', 'name', 'variants', 'reason', 'source_entity_id', 'created_at', 'removed_at'];
    let rows: Array<Record<string, unknown>>;
    try {
      rows = db
        .prepare(
          `SELECT id, name, variants, reason, source_entity_id, created_at, removed_at
             FROM entity_negations
            ${all ? '' : 'WHERE removed_at IS NULL'}
            ORDER BY id DESC`,
        )
        .all() as Array<Record<string, unknown>>;
    } catch {
      rows = [];
    }
    return { columns, rows };
  },
} as const;
