import type { Database } from 'better-sqlite3';

import { writeAudit } from './audit.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { ChronicleInvalidInputError, nowIso, requirePositiveInteger } from './helpers.js';
import type { QueryTable } from './types.js';

export const SUMMARY_MIN_STATEMENTS = 20;
export const SUMMARY_MIN_NEW = 5;
export const SUMMARY_COOLDOWN_HOURS = 24;
export const SUMMARY_BATCH = 3;
export const SUMMARY_MAX_CHARS = 800;
export const SUMMARY_MAX_CITED = 200;

export const ENTITY_SUMMARY_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS entity_summaries (
  entity_id INTEGER PRIMARY KEY REFERENCES entities(id),
  summary TEXT NOT NULL,
  statement_ids TEXT NOT NULL,
  based_on_count INTEGER NOT NULL,
  model TEXT,
  generated_at TEXT NOT NULL,
  generated_by TEXT NOT NULL,
  regen_requested_at TEXT
);`;

export function applyEntitySummarySchema(db: Database): void {
  db.exec(ENTITY_SUMMARY_TABLES_SQL);
}

function cooldownCutoff(now: Date): string {
  return new Date(now.getTime() - SUMMARY_COOLDOWN_HOURS * 3600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function liveStatementCount(db: Database, entityId: number): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM statements
          WHERE retracted_at IS NULL AND (subject_id = $id OR object_id = $id)`,
      )
      .get({ id: entityId }) as { n: number }
  ).n;
}

export interface EntitySummary {
  text: string;
  generated_at: string;
  model: string | null;
  based_on_count: number;
  statement_ids: number[];
  regenerating: boolean;
}

export function readEntitySummary(db: Database, entityId: number): EntitySummary | null {
  const row = db
    .prepare(
      `SELECT summary, statement_ids, based_on_count, model, generated_at, regen_requested_at
         FROM entity_summaries WHERE entity_id = ?`,
    )
    .get(entityId) as
    | {
        summary: string;
        statement_ids: string;
        based_on_count: number;
        model: string | null;
        generated_at: string;
        regen_requested_at: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    text: row.summary,
    generated_at: row.generated_at,
    model: row.model,
    based_on_count: row.based_on_count,
    statement_ids: JSON.parse(row.statement_ids) as number[],
    regenerating: !!row.regen_requested_at && row.regen_requested_at >= row.generated_at,
  };
}

export const ENTITY_SUMMARY_DUE_SQL = `WITH refs AS (
         SELECT subject_id AS eid, id FROM statements WHERE retracted_at IS NULL
         UNION
         SELECT object_id, id FROM statements WHERE retracted_at IS NULL AND object_id IS NOT NULL
       ), agg AS (
         SELECT eid, COUNT(*) AS n FROM refs GROUP BY eid
       )
       SELECT e.id AS entity_id, e.display_name, e.type, agg.n AS statement_count,
              s.based_on_count AS summary_statement_count, s.generated_at AS summary_generated_at,
              CASE WHEN s.entity_id IS NULL THEN 'new'
                   WHEN s.regen_requested_at IS NOT NULL AND s.regen_requested_at >= s.generated_at THEN 'requested'
                   ELSE 'grown' END AS reason
         FROM agg
         JOIN entities e ON e.id = agg.eid AND e.merged_into IS NULL AND e.type != 'occurrence'
         LEFT JOIN entity_summaries s ON s.entity_id = e.id
        WHERE (s.entity_id IS NULL AND agg.n >= $min)
           OR (s.regen_requested_at IS NOT NULL AND s.regen_requested_at >= s.generated_at)
           OR (s.entity_id IS NOT NULL AND agg.n - s.based_on_count >= $new AND s.generated_at <= $cutoff)
        ORDER BY CASE WHEN s.regen_requested_at IS NOT NULL AND s.regen_requested_at >= s.generated_at THEN 0
                      WHEN s.entity_id IS NULL THEN 1 ELSE 2 END,
                 CASE WHEN s.entity_id IS NULL THEN agg.n ELSE agg.n - s.based_on_count END DESC, e.id
        LIMIT $limit`;

export function queryEntitySummaryDue(argv: string[], now: Date = new Date()): QueryTable {
  const limit = argv[0] ? Math.min(requirePositiveInteger('limit', argv[0]), 20) : SUMMARY_BATCH;
  const cutoff = cooldownCutoff(now);
  const columns = [
    'entity_id',
    'display_name',
    'type',
    'statement_count',
    'summary_statement_count',
    'summary_generated_at',
    'reason',
  ];
  const rows = getReadonlyDb()
    .prepare(ENTITY_SUMMARY_DUE_SQL)
    .all({ min: SUMMARY_MIN_STATEMENTS, new: SUMMARY_MIN_NEW, cutoff, limit }) as Array<Record<string, unknown>>;
  return { columns, rows };
}

export function setEntitySummary(argv: string[], actor: string, now: Date = new Date()): { message: string } {
  const entityId = requirePositiveInteger('entity_id', argv[0] ?? '');
  const text = (argv[1] ?? '').trim();
  if (!text) throw new ChronicleInvalidInputError('summary is required');
  if ([...text].length > SUMMARY_MAX_CHARS)
    throw new ChronicleInvalidInputError(`summary is longer than ${SUMMARY_MAX_CHARS} characters; shorten it`);
  let cited: unknown;
  try {
    cited = JSON.parse(argv[2] ?? '');
  } catch {
    throw new ChronicleInvalidInputError('statement_ids must be a JSON array of statement ids');
  }
  if (
    !Array.isArray(cited) ||
    cited.length === 0 ||
    cited.length > SUMMARY_MAX_CITED ||
    !cited.every((x) => Number.isSafeInteger(x) && x > 0)
  )
    throw new ChronicleInvalidInputError(
      `statement_ids must list 1 to ${SUMMARY_MAX_CITED} statement ids the summary is written from`,
    );
  const ids = [...new Set(cited as number[])];
  const db = getWritableDb();
  return db
    .transaction(() => {
      const entity = db.prepare('SELECT id, type, merged_into FROM entities WHERE id = ?').get(entityId) as
        { id: number; type: string; merged_into: number | null } | undefined;
      if (!entity) throw new ChronicleInvalidInputError(`entity ${entityId} not found`);
      if (entity.merged_into !== null || entity.type === 'occurrence')
        throw new ChronicleInvalidInputError(`entity ${entityId} takes no summary`);
      const count = liveStatementCount(db, entityId);
      const prior = db
        .prepare('SELECT based_on_count, generated_at, regen_requested_at FROM entity_summaries WHERE entity_id = ?')
        .get(entityId) as
        { based_on_count: number; generated_at: string; regen_requested_at: string | null } | undefined;
      const requested = !!prior?.regen_requested_at && prior.regen_requested_at >= prior.generated_at;
      if (!requested) {
        if (count < SUMMARY_MIN_STATEMENTS)
          throw new ChronicleInvalidInputError(
            `SUMMARY_NOT_DUE: entity ${entityId} has ${count} live statements; a summary needs ${SUMMARY_MIN_STATEMENTS}`,
          );
        if (prior) {
          if (count - prior.based_on_count < SUMMARY_MIN_NEW)
            throw new ChronicleInvalidInputError(
              `SUMMARY_NOT_DUE: only ${count - prior.based_on_count} new statements since the last summary; ${SUMMARY_MIN_NEW} are needed`,
            );
          if (prior.generated_at > cooldownCutoff(now))
            throw new ChronicleInvalidInputError(
              `SUMMARY_NOT_DUE: written ${prior.generated_at}; an entity is rewritten once a day`,
            );
        }
      }
      const live = (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM statements
              WHERE retracted_at IS NULL AND (subject_id = $id OR object_id = $id)
                AND id IN (SELECT value FROM json_each($ids))`,
          )
          .get({ id: entityId, ids: JSON.stringify(ids) }) as { n: number }
      ).n;
      if (live !== ids.length)
        throw new ChronicleInvalidInputError(
          `statement_ids must all be live statements about entity ${entityId}; ${ids.length - live} are not`,
        );
      const generatedAt = nowIso();
      const model = argv[4] || null;
      db.prepare(
        `INSERT INTO entity_summaries (entity_id, summary, statement_ids, based_on_count, model, generated_at, generated_by, regen_requested_at)
         VALUES ($id, $summary, $ids, $count, $model, $at, $by, NULL)
         ON CONFLICT(entity_id) DO UPDATE SET summary = excluded.summary, statement_ids = excluded.statement_ids,
           based_on_count = excluded.based_on_count, model = excluded.model, generated_at = excluded.generated_at,
           generated_by = excluded.generated_by, regen_requested_at = NULL`,
      ).run({ id: entityId, summary: text, ids: JSON.stringify(ids), count, model, at: generatedAt, by: actor });
      writeAudit(db, actor, {
        action: prior ? 'UPDATE' : 'INSERT',
        tableName: 'entity_summaries',
        rowId: String(entityId),
        reason: argv[3] ? `session ${argv[3]}` : null,
        newValues: JSON.stringify({ based_on_count: count, cited: ids.length, model }),
      });
      return { message: JSON.stringify({ entity_id: entityId, based_on_count: count, generated_at: generatedAt }) };
    })
    .immediate();
}

export function requestEntitySummary(argv: string[], actor: string): { message: string } {
  const entityId = requirePositiveInteger('entity_id', argv[0] ?? '');
  const db = getWritableDb();
  return db
    .transaction(() => {
      const row = db
        .prepare(
          `SELECT s.entity_id FROM entity_summaries s JOIN entities e ON e.id = s.entity_id
            WHERE s.entity_id = ? AND e.merged_into IS NULL`,
        )
        .get(entityId);
      if (!row) throw new ChronicleInvalidInputError(`entity ${entityId} has no summary to regenerate`);
      const at = nowIso();
      db.prepare('UPDATE entity_summaries SET regen_requested_at = ? WHERE entity_id = ?').run(at, entityId);
      writeAudit(db, actor, {
        action: 'UPDATE',
        tableName: 'entity_summaries',
        rowId: String(entityId),
        reason: 'regeneration requested',
        newValues: JSON.stringify({ regen_requested_at: at }),
      });
      return { message: JSON.stringify({ entity_id: entityId, requested_at: at }) };
    })
    .immediate();
}

export const ENTITY_SUMMARY_OPS = {
  'set-entity-summary': (argv: string[], actor: string) => setEntitySummary(argv, actor),
  'request-entity-summary': requestEntitySummary,
};
export const ENTITY_SUMMARY_QUERY_OPS = {
  'query-entity-summary-due': (argv: string[]) => queryEntitySummaryDue(argv),
};
