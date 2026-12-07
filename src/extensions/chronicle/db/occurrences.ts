import type { Database } from 'better-sqlite3';

import { snapshotById, writeAudit } from './audit.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { auditReason, ChronicleInvalidInputError, nowIso } from './helpers.js';
import type { QueryTable } from './types.js';
import { addEntity } from './writes-structure.js';

const DATE_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
const MAX_STATEMENTS = 500;

export type RelatedTarget = (
  | { type: 'entity' | 'occurrence'; id: number; note?: string }
  | { type: 'day'; date: string; note?: string }
  | { type: 'none'; note: string }
) & { legacy_event_id?: number };

export function referenceIds(raw: string | null | undefined, field: string): number[] {
  let values: unknown;
  try {
    values = JSON.parse(raw || '[]');
  } catch {
    throw new ChronicleInvalidInputError(`${field} must be a JSON array`);
  }
  if (!Array.isArray(values) || values.some((v) => !Number.isSafeInteger(v) || v <= 0))
    throw new ChronicleInvalidInputError(`${field} must contain positive integer ids`);
  return [...new Set(values as number[])];
}

export function normalizeRelatedTargets(raw: string | null | undefined, db: Database): RelatedTarget[] {
  let values: unknown;
  try {
    values = JSON.parse(raw || '[]');
  } catch {
    throw new ChronicleInvalidInputError('related_targets must be a JSON array');
  }
  if (!Array.isArray(values)) throw new ChronicleInvalidInputError('related_targets must be a JSON array');
  const targets = values.map((value): RelatedTarget => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new ChronicleInvalidInputError('related_targets contains an invalid target');
    const v = value as Record<string, unknown>;
    const origin = v.legacy_event_id === undefined ? {} : { legacy_event_id: v.legacy_event_id as number };
    if (
      origin.legacy_event_id !== undefined &&
      (!Number.isSafeInteger(origin.legacy_event_id) || origin.legacy_event_id <= 0)
    )
      throw new ChronicleInvalidInputError('legacy_event_id must be a positive integer');
    if (v.note !== undefined && typeof v.note !== 'string')
      throw new ChronicleInvalidInputError('target note must be text');
    const note = typeof v.note === 'string' && v.note.trim() ? { note: v.note.trim() } : {};
    if (v.type === 'none') {
      if (!note.note) throw new ChronicleInvalidInputError('none target requires a note');
      return { type: 'none', note: note.note, ...origin };
    }
    if (v.type === 'day') {
      const parsed = typeof v.date === 'string' ? new Date(`${v.date}T00:00:00Z`) : new Date(NaN);
      if (
        typeof v.date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(v.date) ||
        !Number.isFinite(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== v.date
      )
        throw new ChronicleInvalidInputError('day target requires a valid YYYY-MM-DD date');
      return { type: 'day', date: v.date, ...note, ...origin };
    }
    if ((v.type !== 'entity' && v.type !== 'occurrence') || !Number.isSafeInteger(v.id) || Number(v.id) <= 0)
      throw new ChronicleInvalidInputError('target requires entity/occurrence type and positive integer id');
    let id = Number(v.id);
    const seen = new Set<number>();
    while (true) {
      if (seen.has(id)) throw new ChronicleInvalidInputError('related target merge cycle');
      seen.add(id);
      const entity = db.prepare('SELECT type, merged_into FROM entities WHERE id = ?').get(id) as
        { type: string; merged_into: number | null } | undefined;
      if (!entity) throw new ChronicleInvalidInputError(`related target entity ${id} not found`);
      if (entity.merged_into) {
        id = entity.merged_into;
        continue;
      }
      if ((v.type === 'occurrence') !== (entity.type === 'occurrence'))
        throw new ChronicleInvalidInputError(`related target ${id} has incompatible type`);
      return { type: v.type, id, ...note, ...origin };
    }
  });
  return [...new Map(targets.map((target) => [JSON.stringify(target), target])).values()];
}

export function occurrenceCanonicalName(title: string, date: string | null): string {
  return date ? `${title}（${date}）` : title;
}

function requireReason(reason: string): string {
  const r = reason.trim();
  if (!r) throw new ChronicleInvalidInputError('reason is required');
  return r;
}

function requireStatementIds(ids: unknown, allowEmpty = false): number[] {
  if (!Array.isArray(ids) || (ids.length === 0 && !allowEmpty)) {
    throw new ChronicleInvalidInputError('statement_ids must be a non-empty JSON array of statement ids');
  }
  if (ids.length > MAX_STATEMENTS)
    throw new ChronicleInvalidInputError(`at most ${MAX_STATEMENTS} statements per call`);
  const out = ids.map((v) => Number(v));
  if (out.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new ChronicleInvalidInputError('statement_ids must be positive integers');
  }
  if (new Set(out).size !== out.length) throw new ChronicleInvalidInputError('statement_ids has duplicates');
  return out;
}

function requireOccurrence(db: Database, id: number): void {
  const row = db.prepare('SELECT type, merged_into FROM entities WHERE id = ?').get(id) as
    { type: string; merged_into: number | null } | undefined;
  if (!row) throw new ChronicleInvalidInputError(`occurrence ${id} not found`);
  if (row.type !== 'occurrence')
    throw new ChronicleInvalidInputError(`entity ${id} is a ${row.type}, not an occurrence`);
  if (row.merged_into !== null) {
    throw new ChronicleInvalidInputError(`occurrence ${id} was merged into ${row.merged_into}; use ${row.merged_into}`);
  }
}

function fileStatements(
  db: Database,
  ids: number[],
  occurrenceId: number | null,
  move: boolean,
  reason: string,
  actor: string,
): number {
  const problems: string[] = [];
  const rows = ids.map((id) => {
    const row = db.prepare('SELECT occurrence_id, retracted_at FROM statements WHERE id = ?').get(id) as
      { occurrence_id: number | null; retracted_at: string | null } | undefined;
    if (!row) problems.push(`statement ${id} not found`);
    else if (row.retracted_at !== null) problems.push(`statement ${id} is retracted`);
    else if (occurrenceId !== null && row.occurrence_id !== null && row.occurrence_id !== occurrenceId && !move) {
      problems.push(`statement ${id} is filed under occurrence ${row.occurrence_id}; pass move to refile it`);
    }
    return { id, row };
  });
  if (problems.length > 0) throw new ChronicleInvalidInputError(`nothing filed:\n${problems.join('\n')}`);
  const update = db.prepare('UPDATE statements SET occurrence_id = ? WHERE id = ?');
  let changed = 0;
  for (const { id, row } of rows) {
    if (row?.occurrence_id === occurrenceId) continue;
    const before = snapshotById(db, 'statements', id);
    update.run(occurrenceId, id);
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'statements',
      rowId: String(id),
      reason,
      oldValues: before,
      newValues: snapshotById(db, 'statements', id),
    });
    changed++;
  }
  return changed;
}

export interface AddOccurrenceInput {
  title: string;
  date: string | null;
  statementIds: number[];
  move?: boolean;
  reason: string;
}

export function addOccurrence(input: AddOccurrenceInput, actor: string): { id: number; message: string } {
  const title = input.title.trim();
  if (!title) throw new ChronicleInvalidInputError('title is required');
  const date = input.date?.trim() || null;
  if (date !== null && !DATE_RE.test(date)) {
    throw new ChronicleInvalidInputError('date must be YYYY, YYYY-MM or YYYY-MM-DD');
  }
  const ids = requireStatementIds(input.statementIds, true);
  const reason = requireReason(input.reason);
  const db = getWritableDb();
  return db.transaction(() => {
    const name = occurrenceCanonicalName(title, date);
    const taken = db.prepare(`SELECT id FROM entities WHERE type = 'occurrence' AND canonical_name = ?`).get(name) as
      { id: number } | undefined;
    if (taken) {
      throw new ChronicleInvalidInputError(
        `occurrence "${name}" already exists (id ${taken.id}); file the statements there with assign-occurrence, ` +
          'or give a title that tells the two apart',
      );
    }
    const { id } = addEntity(
      {
        type: 'occurrence',
        canonicalName: occurrenceCanonicalName(title, date),
        displayName: title,
        rationale: reason,
      },
      actor,
    );
    fileStatements(db, ids, id, input.move ?? false, auditReason('add-occurrence', reason), actor);
    return { id, message: `Occurrence added: id=${id}, ${ids.length} statement(s) filed` };
  })();
}

export function assignOccurrence(
  input: { statementIds: number[]; occurrenceId: number | null; move?: boolean; reason: string },
  actor: string,
): { message: string } {
  const ids = requireStatementIds(input.statementIds);
  const reason = requireReason(input.reason);
  const db = getWritableDb();
  return db.transaction(() => {
    if (input.occurrenceId !== null) requireOccurrence(db, input.occurrenceId);
    const changed = fileStatements(
      db,
      ids,
      input.occurrenceId,
      input.move ?? false,
      auditReason('assign-occurrence', reason),
      actor,
    );
    const target = input.occurrenceId === null ? 'unfiled' : `filed under occurrence ${input.occurrenceId}`;
    return { message: `${changed} statement(s) ${target}; ${ids.length - changed} already there` };
  })();
}

export function setOccurrenceParent(
  input: { occurrenceId: number; parentId: number | null; replace?: boolean; reason: string },
  actor: string,
): { message: string } {
  const reason = requireReason(input.reason);
  const db = getWritableDb();
  return db.transaction(() => {
    requireOccurrence(db, input.occurrenceId);
    if (input.parentId !== null) {
      requireOccurrence(db, input.parentId);
      const visited = new Set<number>();
      for (let at: number | null = input.parentId; at !== null && !visited.has(at);) {
        visited.add(at);
        if (at === input.occurrenceId) {
          throw new ChronicleInvalidInputError(
            `occurrence ${input.parentId} is part of ${input.occurrenceId}; it cannot also contain it`,
          );
        }
        at =
          (
            db.prepare('SELECT parent_id FROM occurrence_parents WHERE occurrence_id = ?').get(at) as
              { parent_id: number } | undefined
          )?.parent_id ?? null;
      }
    }
    const before = db.prepare('SELECT * FROM occurrence_parents WHERE occurrence_id = ?').get(input.occurrenceId) as
      { parent_id: number } | undefined;
    if ((before?.parent_id ?? null) === input.parentId) {
      return { message: `occurrence ${input.occurrenceId} is already where it was asked to be` };
    }
    if (before && input.parentId !== null && !input.replace) {
      throw new ChronicleInvalidInputError(
        `occurrence ${input.occurrenceId} is part of ${before.parent_id}; pass replace to move it under ${input.parentId}`,
      );
    }
    if (input.parentId === null) {
      db.prepare('DELETE FROM occurrence_parents WHERE occurrence_id = ?').run(input.occurrenceId);
    } else {
      db.prepare(
        `INSERT INTO occurrence_parents (occurrence_id, parent_id, created_by, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(occurrence_id) DO UPDATE SET parent_id = excluded.parent_id,
           created_by = excluded.created_by, created_at = excluded.created_at`,
      ).run(input.occurrenceId, input.parentId, actor, nowIso());
    }
    const after = db.prepare('SELECT * FROM occurrence_parents WHERE occurrence_id = ?').get(input.occurrenceId);
    writeAudit(db, actor, {
      action: before ? (after ? 'UPDATE' : 'DELETE') : 'INSERT',
      tableName: 'occurrence_parents',
      rowId: String(input.occurrenceId),
      reason: auditReason('set-occurrence-parent', reason),
      oldValues: before ? JSON.stringify(before) : null,
      newValues: after ? JSON.stringify(after) : null,
    });
    return {
      message:
        input.parentId === null
          ? `occurrence ${input.occurrenceId} is no longer part of another`
          : `occurrence ${input.occurrenceId} is part of ${input.parentId}`,
    };
  })();
}

export type LegacyEventTarget =
  | { type: 'occurrence' | 'entity'; id: number; note?: string | null }
  | { type: 'day'; date: string; note?: string | null }
  | { type: 'none'; note: string };

export function mapLegacyEvent(eventId: number, target: LegacyEventTarget, actor: string): void {
  const db = getWritableDb();
  if (target.type === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(target.date)) {
    throw new ChronicleInvalidInputError('a day target needs date YYYY-MM-DD');
  }
  if (target.type === 'none' && !target.note.trim()) {
    throw new ChronicleInvalidInputError('an event that goes nowhere needs a note saying why');
  }
  const info = db
    .prepare(
      `INSERT INTO legacy_event_map (event_id, target_type, target_id, target_date, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      eventId,
      target.type,
      target.type === 'occurrence' || target.type === 'entity' ? target.id : null,
      target.type === 'day' ? target.date : null,
      target.note?.trim() || null,
      actor,
      nowIso(),
    );
  writeAudit(db, actor, {
    action: 'INSERT',
    tableName: 'legacy_event_map',
    rowId: String(info.lastInsertRowid),
    reason: `old event ${eventId} → ${target.type}`,
    oldValues: null,
    newValues: snapshotById(db, 'legacy_event_map', Number(info.lastInsertRowid)),
  });
}

export interface OccurrenceFilter {
  from?: string;
  to?: string;
  entity_id?: number;
  q?: string;
  limit?: number;
}

const OCCURRENCE_COLUMNS = ['id', 'title', 'date', 'parent_id', 'parent_title', 'statements', 'people'];

const DATE_SQL = `CASE WHEN e.canonical_name = e.display_name || '（' || substr(e.canonical_name, length(e.display_name) + 2,
  length(e.canonical_name) - length(e.display_name) - 2) || '）'
  THEN substr(e.canonical_name, length(e.display_name) + 2, length(e.canonical_name) - length(e.display_name) - 2) END`;

export function queryOccurrences(filter: OccurrenceFilter): QueryTable {
  const where = [`e.type = 'occurrence'`, 'e.merged_into IS NULL'];
  const params: Record<string, unknown> = {};
  for (const key of ['from', 'to'] as const) {
    const v = filter[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !DATE_RE.test(v))
      throw new ChronicleInvalidInputError(`${key} must be YYYY, YYYY-MM or YYYY-MM-DD`);
    params[key] = v;
  }
  if (params.from !== undefined) where.push(`(${DATE_SQL}) >= substr($from, 1, length((${DATE_SQL})))`);
  if (params.to !== undefined) where.push(`(${DATE_SQL}) <= $to || '~'`);
  if (filter.entity_id !== undefined) {
    if (!Number.isInteger(filter.entity_id)) throw new ChronicleInvalidInputError('entity_id must be an integer');
    where.push(`EXISTS (SELECT 1 FROM statements s WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL
                AND $entity IN (s.subject_id, s.object_id))`);
    params.entity = filter.entity_id;
  }
  if (filter.q !== undefined) {
    if (typeof filter.q !== 'string' || !filter.q.trim())
      throw new ChronicleInvalidInputError('q must be non-empty text');
    where.push(`e.display_name LIKE $q`);
    params.q = `%${filter.q.trim()}%`;
  }
  const asked = Number(filter.limit);
  const limit = filter.limit != null && Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 200) : 50;
  const rows = getReadonlyDb()
    .prepare(
      `SELECT e.id, e.display_name AS title, ${DATE_SQL} AS date, p.parent_id, pe.display_name AS parent_title,
              (SELECT COUNT(*) FROM statements s WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL) AS statements,
              (SELECT group_concat(name, '、') FROM (
                 SELECT DISTINCT x.display_name AS name FROM statements s JOIN entities x ON x.id IN (s.subject_id, s.object_id)
                  WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL AND x.type IN ('person', 'group') LIMIT 8)) AS people
         FROM entities e
         LEFT JOIN occurrence_parents p ON p.occurrence_id = e.id
         LEFT JOIN entities pe ON pe.id = p.parent_id
        WHERE ${where.join(' AND ')}
        ORDER BY date DESC, e.id DESC
        LIMIT ${limit}`,
    )
    .all(params) as Array<Record<string, unknown>>;
  return { columns: OCCURRENCE_COLUMNS, rows };
}

export const OCCURRENCE_QUERY_OPS: Record<string, (argv: string[]) => QueryTable> = {
  'query-occurrences': (argv) => {
    let raw: unknown;
    try {
      raw = JSON.parse(argv[0] || '{}');
    } catch {
      throw new ChronicleInvalidInputError('filter must be a JSON object');
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ChronicleInvalidInputError('filter must be a JSON object');
    }
    return queryOccurrences(raw as OccurrenceFilter);
  },
};

function parseIds(raw: string | undefined): unknown {
  if (!raw) throw new ChronicleInvalidInputError('statement_ids is required');
  try {
    return JSON.parse(raw);
  } catch {
    throw new ChronicleInvalidInputError('statement_ids must be a JSON array');
  }
}

export const OCCURRENCE_OPS: Record<string, (argv: string[], actor: string) => { message: string }> = {
  'add-occurrence': (argv, actor) =>
    addOccurrence(
      {
        title: argv[0] ?? '',
        date: argv[1] || null,
        statementIds: parseIds(argv[2]) as number[],
        reason: argv[3] ?? '',
      },
      actor,
    ),
  'set-occurrence-parent': (argv, actor) =>
    setOccurrenceParent(
      {
        occurrenceId: Number(argv[0]),
        parentId: argv[1] ? Number(argv[1]) : null,
        replace: argv[2] === '1',
        reason: argv[3] ?? '',
      },
      actor,
    ),
  'assign-occurrence': (argv, actor) =>
    assignOccurrence(
      {
        statementIds: parseIds(argv[0]) as number[],
        occurrenceId: argv[1] ? Number(argv[1]) : null,
        move: argv[2] === '1',
        reason: argv[3] ?? '',
      },
      actor,
    ),
};
