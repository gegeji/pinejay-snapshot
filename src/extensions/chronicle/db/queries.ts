import type { Database, Statement } from 'better-sqlite3';
import { z } from 'zod';

import { latestDraftVersionSql } from './draft-versions.js';
import { COUNT_N, decodeRow, decodeRows, plainRows } from './row-decode.js';
import { getReadonlyDb } from './connection.js';
import { DEFAULT_BATCH_GAP_MINUTES, FRAGMENT_BATCH_COLUMNS, PENDING_FRAGMENT_PREDICATE } from './fragment-claims.js';
import { normalizeHan } from './han-normalize.js';
import {
  ChronicleInvalidInputError,
  daysAgoLocalDate,
  legacyEventIdsSql,
  legacyEventsSql,
  mentionsLegacyEventSql,
  nowIso,
  requestAboutEntitySql,
  requireIsoTimestamp,
  requirePositiveInteger,
} from './helpers.js';
import type { QueryTable } from './types.js';
import { STATEMENT_SELECT } from './views.js';
import type { MultiSectionResult, QuerySection } from '../../../shared/contracts/shared/chronicle-wire.js';

export type { MultiSectionResult, QuerySection } from '../../../shared/contracts/shared/chronicle-wire.js';

function runQuery(
  db: Database,
  sql: string,
  params: Record<string, unknown> = {},
  defaultCols: string[] = [],
): QueryTable {
  const stmt = db.prepare(sql);
  const rows = plainRows(stmt.all(params), 'chronicle query');
  let columns: string[];
  if (rows.length > 0) {
    columns = Object.keys(rows[0]);
  } else {
    try {
      const cols = (stmt as Statement).columns().map((c) => c.name);
      columns = cols.length > 0 ? cols : defaultCols;
    } catch {
      columns = defaultCols;
    }
  }
  return { columns, rows };
}

export function parseFlagArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i];
    if (tok && tok.startsWith('--') && i + 1 < argv.length) {
      out[tok.slice(2)] = argv[i + 1]!;
      i += 2;
    } else {
      i += 1;
    }
  }
  return out;
}

function likeAround(value: string): string {
  return `%${value}%`;
}

function nameMatchSql(alias: string, like = 'like', likeNorm = 'likeNorm'): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const arm = (param: string) =>
    `${col('display_name')} LIKE $${param} OR ${col('canonical_name')} LIKE $${param} OR ${col('aliases')} LIKE $${param}`;
  return `${arm(like)} OR ${arm(likeNorm)}`;
}

function listedEntitySql(alias: string): string {
  const named = (extra: string) =>
    `EXISTS (SELECT 1 FROM statements ref WHERE (ref.subject_id = ${alias}.id OR ref.object_id = ${alias}.id OR ref.holder_id = ${alias}.id)${extra})`;
  return `(${alias}.type = 'occurrence' OR ${named(' AND ref.retracted_at IS NULL')} OR NOT ${named('')})`;
}

function nameMatchParams(needle: string): { like: string; likeNorm: string } {
  return { like: likeAround(needle), likeNorm: likeAround(normalizeHan(needle)) };
}

function sourceFlagsCsvSql(alias: string): string {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const joined =
    `(CASE WHEN ${col('is_self')}=1 THEN 'self,' ELSE '' END) || ` +
    `(CASE WHEN ${col('is_hearsay')}=1 THEN 'hearsay,' ELSE '' END) || ` +
    `(CASE WHEN ${col('is_archival')}=1 THEN 'archival,' ELSE '' END) || ` +
    `(CASE WHEN ${col('is_ai_generated')}=1 THEN 'ai_generated,' ELSE '' END)`;
  return `(CASE WHEN TRIM(${joined}, ',') = '' THEN 'unclassified' ELSE TRIM(${joined}, ',') END)`;
}

export function queryFragmentBatches(args: { minutes?: number } = {}): QueryTable {
  const minutes = args.minutes ?? DEFAULT_BATCH_GAP_MINUTES;
  const db = getReadonlyDb();
  const sql = `
    WITH ordered AS (
      SELECT
        id,
        raw_text,
        conversation_date,
        created_at,
        julianday(created_at) AS created_jd,
        LAG(julianday(created_at)) OVER (ORDER BY julianday(created_at), id) AS prev_created_jd
      FROM fragments
      WHERE ${PENDING_FRAGMENT_PREDICATE}
    ),
    marked AS (
      SELECT
        *,
        CASE
          WHEN prev_created_jd IS NULL THEN 1
          WHEN (created_jd - prev_created_jd) * 1440.0 > $minutes THEN 1
          ELSE 0
        END AS starts_batch
      FROM ordered
    ),
    grouped AS (
      SELECT
        *,
        SUM(starts_batch) OVER (ORDER BY created_jd, id ROWS UNBOUNDED PRECEDING) AS batch_id
      FROM marked
    )
    SELECT
      GROUP_CONCAT(id, ',') AS fragment_ids,
      MIN(created_at) AS first_created_at,
      MAX(created_at) AS last_created_at,
      COUNT(*) AS fragment_count,
      GROUP_CONCAT(substr(raw_text, 1, 120), ' | ') AS text_preview
    FROM grouped
    GROUP BY batch_id
    ORDER BY first_created_at ASC
  `;
  return runQuery(db, sql, { minutes }, FRAGMENT_BATCH_COLUMNS);
}

export interface QueryObservationsArgs {
  targetType: string;
  targetId: number;
  aspect?: string | null;
  since?: string | null;
}

export interface QueryJournalArgs {
  since?: string | null;
  until?: string | null;
  tag?: string | null;
  mood?: string | null;
}

export interface QueryEventsArgs {
  since?: string | null;
  until?: string | null;
  category?: string | null;
}

export function search(args: { keyword: string }): MultiSectionResult {
  const db = getReadonlyDb();
  const { like: kw, likeNorm: kwNorm } = nameMatchParams(args.keyword);
  const p = { kw, kwNorm };
  const sections: QuerySection[] = [
    {
      heading: 'Fragments',
      table: runQuery(
        db,
        `SELECT id, substr(raw_text, 1, 120) AS text_preview, conversation_date, statement_status
         FROM fragments WHERE raw_text LIKE $kw AND ${latestDraftVersionSql('id')}
         ORDER BY conversation_date DESC LIMIT 20`,
        p,
        ['id', 'text_preview', 'conversation_date', 'statement_status'],
      ),
    },
    {
      heading: 'Statements',
      table: runQuery(
        db,
        `${STATEMENT_SELECT(null)} AND s.content LIKE $kw
         ORDER BY s.said_at DESC, s.id DESC LIMIT 20`,
        p,
        [
          'id',
          'fragment_id',
          'subject_id',
          'kind',
          'content',
          'said_at',
          'rank',
          'holder_id',
          'holder',
          'occurrence_id',
        ],
      ),
    },
    {
      heading: 'Entities',
      table: withEnded(
        db,
        runQuery(
          db,
          `SELECT id, type, display_name, canonical_name, aliases
           FROM entities WHERE merged_into IS NULL AND ${listedEntitySql('entities')}
             AND (${nameMatchSql('', 'kw', 'kwNorm')})`,
          p,
          ['id', 'type', 'display_name', 'canonical_name', 'aliases'],
        ),
      ),
    },
  ];
  return { sections };
}

const ENDABLE_ENTITY_TYPES: readonly string[] = ['place', 'organization', 'group', 'concept'];

export const ENTITY_END_ATTRIBUTES: readonly string[] = [];

export function withEnded(
  db: Database,
  table: QueryTable,
  endAttributes: readonly string[] = ENTITY_END_ATTRIBUTES,
): QueryTable {
  const ids = table.rows.filter((r) => ENDABLE_ENTITY_TYPES.includes(String(r.type))).map((r) => Number(r.id));
  const ended = new Set<number>();
  if (ids.length > 0 && endAttributes.length > 0) {
    const stated = db
      .prepare(
        `SELECT DISTINCT s.subject_id FROM statements s
         WHERE s.subject_id IN (SELECT value FROM json_each($ids))
           AND s.attribute IN (SELECT value FROM json_each($attributes))
           AND s.retracted_at IS NULL AND s.rank != 'deprecated'`,
      )
      .all({ ids: JSON.stringify(ids), attributes: JSON.stringify(endAttributes) });
    for (const s of decodeRows(z.object({ subject_id: z.number() }), stated, 'statements subject_id')) {
      ended.add(s.subject_id);
    }
  }
  return {
    columns: [...table.columns, 'ended'],
    rows: table.rows.map((r) => ({ ...r, ended: ended.has(Number(r.id)) })),
  };
}

export function queryDormantEntities(args: { days?: number } = {}): QueryTable {
  const days = args.days ?? 30;
  const db = getReadonlyDb();
  const cutoff = daysAgoLocalDate(days);
  const sql = `WITH mentions AS (
                 SELECT subject_id AS entity_id, id, said_at FROM statements WHERE retracted_at IS NULL
                 UNION
                 SELECT object_id AS entity_id, id, said_at FROM statements WHERE retracted_at IS NULL AND object_id IS NOT NULL
                 UNION
                 SELECT holder_id AS entity_id, id, said_at FROM statements WHERE retracted_at IS NULL AND holder_id IS NOT NULL
               )
               SELECT ent.id, ent.display_name, ent.canonical_name,
                      COUNT(*) AS statement_count, MAX(m.said_at) AS last_said_at
               FROM entities ent JOIN mentions m ON m.entity_id = ent.id
               WHERE ent.id != 1 AND ent.merged_into IS NULL AND ent.type != 'occurrence'
               GROUP BY ent.id
               HAVING COUNT(*) >= 2 AND MAX(m.said_at) < $cutoff
               ORDER BY statement_count DESC, last_said_at ASC, ent.id
               LIMIT 20`;
  return runQuery(db, sql, { cutoff }, ['id', 'display_name', 'canonical_name', 'statement_count', 'last_said_at']);
}

export function queryPendingTopics(args: { status?: string } = {}): QueryTable {
  const db = getReadonlyDb();
  const status = args.status ?? 'pending';
  const sql = `SELECT id, topic, context, status, priority, conversation_date,
                      related_entity_ids, related_targets
               FROM pending_topics
               WHERE status = $status
               ORDER BY created_at ASC`;
  return runQuery(db, sql, { status }, [
    'id',
    'topic',
    'context',
    'status',
    'priority',
    'conversation_date',
    'related_entity_ids',
    'related_targets',
  ]);
}

export type ClarificationMode = 'open' | 'asked' | 'due' | 'all';

export interface QueryClarificationArgs {
  mode?: ClarificationMode;
  limit?: number;
  nowIso?: string;
}

export function queryClarificationRequests(args: QueryClarificationArgs = {}): QueryTable {
  const db = getReadonlyDb();
  const mode = args.mode ?? 'open';
  const limit = requirePositiveInteger('limit', args.limit ?? 10);
  const ts = args.nowIso ?? nowIso();
  requireIsoTimestamp('now_iso', ts);

  let whereClause: string;
  const params: Record<string, unknown> = { limit };
  switch (mode) {
    case 'open':
      whereClause = `status = 'open'`;
      break;
    case 'asked':
      whereClause = `status = 'asked'`;
      break;
    case 'due':
      whereClause = `status IN ('open','asked') AND risk_level IN ('medium','low') AND (next_ask_after IS NULL OR next_ask_after <= $now)`;
      params.now = ts;
      break;
    case 'all':
      whereClause = `1 = 1`;
      break;
    default:
      throw new Error(`mode must be open, asked, due, or all; got: ${mode as string}`);
  }

  const sql = `SELECT id, request_type, risk_level, status, question, context,
                      source_fragment_ids, related_entity_ids, related_targets,
                      created_at, last_asked_at, next_ask_after, asked_count, resolution_note
               FROM clarification_requests
               WHERE ${whereClause}
               ORDER BY CASE risk_level WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                        datetime(created_at) ASC,
                        id ASC
               LIMIT $limit`;
  return runQuery(db, sql, params, [
    'id',
    'request_type',
    'risk_level',
    'status',
    'question',
    'context',
    'source_fragment_ids',
    'related_entity_ids',
    'related_targets',
    'created_at',
    'last_asked_at',
    'next_ask_after',
    'asked_count',
    'resolution_note',
  ]);
}

export type ClarificationPanelStatus =
  'active' | 'closed' | 'all' | 'open' | 'asked' | 'resolved' | 'dismissed' | 'user_unknown';

export interface ClarificationPanelArgs {
  status?: ClarificationPanelStatus;
  limit?: number;
  offset?: number;
  id?: number;
  record?: { kind: 'entity' | 'event' | 'fragment'; id: number };
  keyword?: string;
  requestType?: string;
  risk?: string;
}

const CLARIFICATION_RISKS = ['high', 'medium', 'low'] as const;

const CLARIFICATION_PANEL_COLS = [
  'id',
  'request_type',
  'risk_level',
  'status',
  'question',
  'context',
  'source_fragment_ids',
  'related_entity_ids',
  'related_event_ids',
  'related_targets',
  'related_entities',
  'related_events',
  'created_at',
  'last_asked_at',
  'next_ask_after',
  'asked_count',
  'resolved_at',
  'resolution_fragment_id',
  'resolution_note',
  'created_by',
  'status_actor',
  'status_changed_at',
  'status_reason',
];

function parseRecordArg(arg: string): ClarificationPanelArgs['record'] {
  const m = /^(entity|event|fragment):(\d+)$/.exec(arg);
  if (!m) throw new Error(`record must be entity:<id>, event:<id> or fragment:<id>; got: ${arg}`);
  return { kind: m[1] as 'entity' | 'event' | 'fragment', id: Number(m[2]) };
}

export function clarificationRequestsPanel(args: ClarificationPanelArgs = {}): QueryTable {
  return clarificationPanelPage(args).table;
}

function clarificationPanelPage(args: ClarificationPanelArgs): {
  table: QueryTable;
  limit: number;
  offset: number;
  total: number;
} {
  const db = getReadonlyDb();
  const status = args.status ?? 'all';
  const limit = requirePositiveInteger('limit', args.limit ?? 200);
  const offset = args.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) throw new Error(`offset must be a non-negative integer; got: ${offset}`);
  const params: Record<string, unknown> = { limit, offset };
  let whereClause: string;
  switch (status) {
    case 'active':
      whereClause = `cr.status IN ('open','asked')`;
      break;
    case 'closed':
      whereClause = `cr.status IN ('resolved','dismissed','user_unknown')`;
      break;
    case 'all':
      whereClause = '1 = 1';
      break;
    case 'open':
    case 'asked':
    case 'resolved':
    case 'dismissed':
    case 'user_unknown':
      whereClause = 'cr.status = $status';
      params.status = status;
      break;
    default:
      throw new Error(
        `status must be active, closed, all, open, asked, resolved, dismissed, or user_unknown; got: ${status as string}`,
      );
  }

  if (args.id !== undefined) {
    if (!Number.isInteger(args.id) || args.id <= 0) throw new Error(`id must be a positive integer; got: ${args.id}`);
    whereClause = `${whereClause} AND cr.id = $id`;
    params.id = args.id;
  }

  if (args.record !== undefined) {
    const { kind, id } = args.record;
    if (!Number.isInteger(id) || id <= 0) throw new Error(`record id must be a positive integer; got: ${id}`);
    const match = {
      entity: requestAboutEntitySql('cr', '$record_id'),
      event: mentionsLegacyEventSql('cr', '$record_id'),
      fragment: `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(cr.source_fragment_ids) THEN cr.source_fragment_ids ELSE '[]' END) WHERE CAST(value AS INTEGER) = $record_id)`,
    }[kind];
    if (!match) throw new Error(`record kind must be entity, event or fragment; got: ${kind as string}`);
    whereClause = `${whereClause} AND (${match})`;
    params.record_id = id;
  }

  const keyword = args.keyword?.trim();
  if (keyword) {
    const escaped = keyword.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
    whereClause = `${whereClause} AND (cr.question LIKE $keyword ESCAPE '\\' OR COALESCE(cr.context, '') LIKE $keyword ESCAPE '\\')`;
    params.keyword = `%${escaped}%`;
  }
  if (args.requestType) {
    whereClause = `${whereClause} AND cr.request_type = $request_type`;
    params.request_type = args.requestType;
  }
  if (args.risk) {
    if (!(CLARIFICATION_RISKS as readonly string[]).includes(args.risk))
      throw new ChronicleInvalidInputError(`risk must be one of ${CLARIFICATION_RISKS.join(', ')}`);
    whereClause = `${whereClause} AND cr.risk_level = $risk`;
    params.risk = args.risk;
  }

  const order = `CASE cr.status WHEN 'open' THEN 0 WHEN 'asked' THEN 1 ELSE 2 END,
             datetime(cr.created_at) DESC,
             cr.id DESC`;
  const sql = `
    WITH page AS (
      SELECT cr.* FROM clarification_requests cr
       WHERE ${whereClause}
       ORDER BY ${order}
       LIMIT $limit OFFSET $offset
    )
    SELECT
      cr.id, cr.request_type, cr.risk_level, cr.status, cr.question, cr.context,
      cr.source_fragment_ids, cr.related_entity_ids, ${legacyEventIdsSql('cr')} AS related_event_ids, cr.related_targets,
      (
        SELECT COALESCE(json_group_array(json_object(
          'id', CAST(j.value AS INTEGER),
          'label', COALESCE(ent.display_name, '实体 #' || j.value),
          'sub', CASE
            WHEN ent.canonical_name IS NOT NULL AND ent.display_name IS NOT NULL AND ent.canonical_name != ent.display_name
            THEN ent.canonical_name ELSE NULL END,
          'type', ent.type,
          'name', ent.display_name,
          'canonical_name', ent.canonical_name
        )), '[]')
        FROM (
          SELECT CAST(value AS INTEGER) AS value FROM json_each(CASE WHEN json_valid(cr.related_entity_ids) THEN cr.related_entity_ids ELSE '[]' END)
          UNION
          SELECT json_extract(value, '$.id') AS value FROM json_each(CASE WHEN json_valid(cr.related_targets) THEN cr.related_targets ELSE '[]' END)
          WHERE json_extract(value, '$.type') IN ('entity','occurrence')
        ) j
        LEFT JOIN entities ent ON ent.id = CAST(j.value AS INTEGER)
      ) AS related_entities,
      ${legacyEventsSql('cr', "cr.status NOT IN ('open','asked')")} AS related_events,
      cr.created_at, cr.last_asked_at, cr.next_ask_after, cr.asked_count,
      cr.resolved_at, cr.resolution_fragment_id, cr.resolution_note,
      ca.actor AS created_by,
      COALESCE(la.actor, ca.actor) AS status_actor,
      COALESCE(la.timestamp, cr.created_at) AS status_changed_at,
      COALESCE(la.reason, ca.reason) AS status_reason
    FROM page cr
    LEFT JOIN audit_log la ON la.id = (
      SELECT MAX(a.id) FROM audit_log a
       WHERE a.table_name = 'clarification_requests' AND a.row_id = CAST(cr.id AS TEXT)
         AND json_extract(a.new_values, '$.status') IS NOT NULL
         AND json_extract(a.new_values, '$.status') IS NOT json_extract(a.old_values, '$.status'))
    LEFT JOIN audit_log ca ON ca.id = (
      SELECT MIN(a.id) FROM audit_log a
       WHERE a.table_name = 'clarification_requests' AND a.row_id = CAST(cr.id AS TEXT)
         AND a.action IN ('INSERT','EXISTING'))
    ORDER BY ${order}`;
  const table = runQuery(db, sql, params, CLARIFICATION_PANEL_COLS);
  const { limit: _limit, offset: _offset, ...filterParams } = params;
  const total = decodeRow(
    COUNT_N,
    db.prepare(`SELECT COUNT(*) AS n FROM clarification_requests cr WHERE ${whereClause}`).get(filterParams),
    'clarification_requests count',
  ).n;
  return {
    table: {
      columns: [...table.columns, 'total_count'],
      rows: table.rows.map((row) => ({ ...row, total_count: total })),
    },
    limit,
    offset,
    total,
  };
}

export function clarificationRequestsPanelWithTotal(args: ClarificationPanelArgs = {}): MultiSectionResult {
  const { table, limit, offset, total } = clarificationPanelPage(args);
  return {
    sections: [
      { heading: 'Clarification requests', table },
      {
        heading: 'Clarification requests page',
        table: {
          columns: ['limit', 'offset', 'total', 'has_more'],
          rows: [{ limit, offset, total, has_more: offset + table.rows.length < total ? 1 : 0 }],
        },
      },
    ],
  };
}

export interface QuerySourceDocumentsArgs {
  type?: string | null;
  since?: string | null;
  publication?: string | null;
}

export function querySourceDocuments(args: QuerySourceDocumentsArgs = {}): QueryTable {
  const db = getReadonlyDb();
  const whereParts: string[] = [];
  const params: Record<string, unknown> = {};
  if (args.type) {
    whereParts.push('document_type = $type');
    params.type = args.type;
  }
  if (args.since) {
    whereParts.push('original_date >= $since');
    params.since = args.since;
  }
  if (args.publication) {
    whereParts.push('publication LIKE $pub');
    params.pub = likeAround(args.publication);
  }
  const where = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const sql = `SELECT id, title, publication, original_date, document_type,
                      substr(raw_content, 1, 120) AS content_preview,
                      conversation_date
               FROM source_documents
               ${where}
               ORDER BY COALESCE(original_date, conversation_date) DESC
               LIMIT 30`;
  return runQuery(db, sql, params, [
    'id',
    'title',
    'publication',
    'original_date',
    'document_type',
    'content_preview',
    'conversation_date',
  ]);
}

export function searchSources(args: { keyword: string }): QueryTable {
  const db = getReadonlyDb();
  const kw = likeAround(args.keyword);
  const sql = `SELECT id, title, publication, original_date, document_type,
                      substr(raw_content, 1, 150) AS content_preview
               FROM source_documents
               WHERE raw_content LIKE $kw OR title LIKE $kw
               ORDER BY COALESCE(original_date, conversation_date) DESC
               LIMIT 20`;
  try {
    return runQuery(db, sql, { kw }, [
      'id',
      'title',
      'publication',
      'original_date',
      'document_type',
      'content_preview',
    ]);
  } catch {
    return {
      columns: ['id', 'title', 'publication', 'original_date', 'document_type', 'content_preview'],
      rows: [],
    };
  }
}

export function auditHistory(args: { table: string; rowId: string }): QueryTable {
  const db = getReadonlyDb();
  const sql = `SELECT id, timestamp, actor, action, reason,
                      old_values, new_values,
                      substr(COALESCE(old_values,''), 1, 120) AS old_preview,
                      substr(COALESCE(new_values,''), 1, 120) AS new_preview
               FROM audit_log
               WHERE table_name = $table AND row_id = $rowId
               ORDER BY timestamp ASC, id ASC`;
  return runQuery(db, sql, { table: args.table, rowId: args.rowId }, [
    'id',
    'timestamp',
    'actor',
    'action',
    'reason',
    'old_values',
    'new_values',
    'old_preview',
    'new_preview',
  ]);
}

export function auditToday(args: { actor?: string | null } = {}): QueryTable {
  const db = getReadonlyDb();
  const params: Record<string, unknown> = {};
  let where = `WHERE date(timestamp) = date('now')`;
  if (args.actor) {
    where += ` AND actor = $actor`;
    params.actor = args.actor;
  }
  const sql = `SELECT id, timestamp, actor, action, table_name, row_id,
                      substr(COALESCE(reason,''), 1, 60) AS reason_preview
               FROM audit_log
               ${where}
               ORDER BY id DESC`;
  return runQuery(db, sql, params, ['id', 'timestamp', 'actor', 'action', 'table_name', 'row_id', 'reason_preview']);
}

export function auditRecent(args: { limit?: number; offset?: number } = {}): QueryTable {
  const db = getReadonlyDb();
  const limit = args.limit ?? 50;
  const offset = args.offset ?? 0;
  const sql = `SELECT id, timestamp, actor, action, table_name, row_id,
                      substr(COALESCE(reason,''), 1, 60) AS reason_preview
               FROM audit_log
               ORDER BY id DESC
               LIMIT $limit OFFSET $offset`;
  return runQuery(db, sql, { limit, offset }, [
    'id',
    'timestamp',
    'actor',
    'action',
    'table_name',
    'row_id',
    'reason_preview',
  ]);
}

export function auditCheck(): MultiSectionResult {
  const db = getReadonlyDb();
  const tables = ['entities', 'statements', 'fragments', 'entity_names', 'statement_links'];
  const warnings: Array<{ table: string; gap_ids: string }> = [];
  for (const tbl of tables) {
    try {
      const rows = decodeRows(
        z.object({ id: z.union([z.number(), z.string()]) }),
        db
          .prepare(
            `SELECT id FROM ${tbl}
           WHERE created_at >= datetime('now', '-1 day')
             AND CAST(id AS TEXT) NOT IN (
               SELECT row_id FROM audit_log
               WHERE table_name = $tbl AND action IN ('INSERT', 'EXISTING')
             )`,
          )
          .all({ tbl }),
        `${tbl} id`,
      );
      if (rows.length > 0) {
        warnings.push({ table: tbl, gap_ids: rows.map((r) => String(r.id)).join(',') });
      }
    } catch {}
  }
  return {
    sections: [
      {
        heading: 'Audit gap detection',
        table: { columns: ['table', 'gap_ids'], rows: warnings },
      },
    ],
  };
}

export function queryPlaces(args: { 'min-count'?: string; minCount?: number } = {}): MultiSectionResult {
  const raw = args.minCount ?? Number(args['min-count'] ?? 1);
  const minCount = Number.isFinite(raw) && raw > 0 ? raw : 1;
  const places = listEntities({ type: 'place', limit: 200 });
  const statements = runQuery(
    getReadonlyDb(),
    `SELECT s.id, s.fragment_id, s.subject_id, subj.display_name AS subject, s.object_id,
      obj.display_name AS object, s.kind, s.content, s.excerpt, s.said_at, s.valid_from,
      s.valid_to, s.holder_id, h.display_name AS holder, s.occurrence_id,
      o.display_name AS occurrence_title, s.rank
      FROM statements s JOIN entities subj ON subj.id = s.subject_id
      LEFT JOIN entities obj ON obj.id = s.object_id
      LEFT JOIN entities h ON h.id = s.holder_id LEFT JOIN entities o ON o.id = s.occurrence_id
      WHERE s.retracted_at IS NULL AND (subj.type = 'place' OR obj.type = 'place')
      ORDER BY s.said_at DESC, s.id DESC LIMIT 200`,
    {},
  );
  return {
    sections: [
      {
        heading: 'Place entities',
        table: { ...places, rows: places.rows.filter((p) => minCount <= 1 || Number(p.statement_count) >= minCount) },
      },
      { heading: 'Statements', table: statements },
    ],
  };
}

export const ANY_ENTITY_TYPE = 'any';
const SEARCHABLE_ENTITY_TYPES = ['person', 'group', 'place', 'organization', 'occurrence'] as const;
const SEARCH_TYPE_LABELS: Readonly<Record<string, string>> = {
  person: '人物',
  group: '集合',
  place: '地点',
  organization: '机构',
  occurrence: '事件',
};

export interface ListEntitiesArgs {
  type?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
  withChecks?: boolean;
  includeOccurrences?: boolean;
}

function entityListWhere(
  args: ListEntitiesArgs,
  ignoreType = false,
): { whereSql: string; params: Record<string, unknown> } {
  const where: string[] = ['merged_into IS NULL', listedEntitySql('entities')];
  const params: Record<string, unknown> = {};
  const anyType = args.type === ANY_ENTITY_TYPE;
  if (anyType && !ignoreType) {
    where.push(`type IN (${SEARCHABLE_ENTITY_TYPES.map((t) => `'${t}'`).join(', ')})`);
  } else if (args.type && !ignoreType) {
    where.push('type = $type');
    params.type = args.type;
  } else if (!args.includeOccurrences) {
    where.push(`type != 'occurrence'`);
  }
  if (args.q) {
    where.push(
      anyType
        ? `(${nameMatchSql('', 'q', 'qNorm')} OR EXISTS (SELECT 1 FROM entity_names n WHERE n.entity_id = entities.id AND (n.name LIKE $q OR n.name LIKE $qNorm)))`
        : `(${nameMatchSql('', 'q', 'qNorm')})`,
    );
    const { like, likeNorm } = nameMatchParams(args.q);
    params.q = like;
    params.qNorm = likeNorm;
  }
  return { whereSql: `WHERE ${where.join(' AND ')}`, params };
}

const ENTITY_STATEMENT_AGGREGATE = `WITH refs AS (
    SELECT subject_id AS eid, id, occurrence_id, said_at FROM statements WHERE retracted_at IS NULL
    UNION
    SELECT object_id, id, occurrence_id, said_at FROM statements WHERE retracted_at IS NULL AND object_id IS NOT NULL
    UNION
    SELECT occurrence_id, id, occurrence_id, said_at FROM statements WHERE retracted_at IS NULL AND occurrence_id IS NOT NULL
  ), agg AS (
    SELECT eid, COUNT(*) AS statement_count, COUNT(DISTINCT occurrence_id) AS occurrence_count,
           MIN(said_at) AS first_said_at, MAX(said_at) AS last_said_at
      FROM refs GROUP BY eid
  )`;

export function listEntitiesSql(whereSql: string): string {
  return `${ENTITY_STATEMENT_AGGREGATE}
               SELECT entities.id, entities.type, entities.display_name, entities.canonical_name,
                      entities.aliases, entities.last_updated,
                      COALESCE(agg.statement_count, 0) AS statement_count,
                      COALESCE(agg.occurrence_count, 0) AS occurrence_count,
                      agg.first_said_at AS first_said_at,
                      agg.last_said_at AS last_said_at
               FROM entities
               LEFT JOIN agg ON agg.eid = entities.id
               ${whereSql}
               ORDER BY agg.last_said_at DESC, entities.id DESC
               LIMIT $limit OFFSET $offset`;
}

function pendingChecksByEntity(db: Database, ids: number[]): Map<number, number> {
  const known = pendingCountsFor(db);
  const missing = ids.filter((id) => !known.has(id));
  for (const [id, n] of countPendingChecks(db, missing)) known.set(id, n);
  return new Map(ids.map((id) => [id, known.get(id) ?? 0]));
}

const PENDING_COUNTS_MAX_AGE_MS = 5 * 60_000;
const pendingCountsByDb = new WeakMap<Database, { dataVersion: number; atMs: number; counts: Map<number, number> }>();

function pendingCountsFor(db: Database): Map<number, number> {
  const dataVersion = decodeRow(z.number(), db.pragma('data_version', { simple: true }), 'pragma data_version');
  const nowMs = Date.now();
  const entry = pendingCountsByDb.get(db);
  if (entry && entry.dataVersion === dataVersion && nowMs - entry.atMs < PENDING_COUNTS_MAX_AGE_MS) return entry.counts;
  const counts = new Map<number, number>();
  pendingCountsByDb.set(db, { dataVersion, atMs: nowMs, counts });
  return counts;
}

function countPendingChecks(db: Database, ids: number[]): Map<number, number> {
  const counts = new Map<number, number>(ids.map((id) => [id, 0]));
  if (ids.length === 0) return counts;
  const questions = db
    .prepare(
      `SELECT CAST(p.value AS INTEGER) AS eid, COUNT(*) AS n
         FROM json_each($ids) p
         JOIN clarification_requests cr ON cr.status IN ('open','asked')
          AND ${requestAboutEntitySql('cr', 'CAST(p.value AS INTEGER)')}
        GROUP BY p.value`,
    )
    .all({ ids: JSON.stringify(ids) });
  for (const row of decodeRows(
    z.object({ eid: z.number(), n: z.number() }),
    questions,
    'clarification_requests open questions by entity',
  ))
    counts.set(row.eid, (counts.get(row.eid) ?? 0) + row.n);
  return counts;
}

export function listEntities(args: ListEntitiesArgs = {}): QueryTable {
  const db = getReadonlyDb();
  const filter = entityListWhere(args);
  const params: Record<string, unknown> = {
    ...filter.params,
    limit: requirePositiveInteger('limit', args.limit ?? 100),
    offset: Math.max(0, args.offset ?? 0),
  };
  const table = runQuery(db, listEntitiesSql(filter.whereSql), params, [
    'id',
    'type',
    'display_name',
    'canonical_name',
    'aliases',
    'last_updated',
    'statement_count',
    'occurrence_count',
    'first_said_at',
    'last_said_at',
  ]);
  const labelled: QueryTable =
    args.type === ANY_ENTITY_TYPE
      ? {
          columns: [...table.columns, 'type_label'],
          rows: table.rows.map((r) => ({ ...r, type_label: SEARCH_TYPE_LABELS[String(r.type)] ?? String(r.type) })),
        }
      : table;
  if (!args.withChecks) return labelled;
  const pending = pendingChecksByEntity(
    db,
    table.rows.map((r) => Number(r.id)),
  );
  return {
    columns: [...labelled.columns, 'pending_check_count'],
    rows: labelled.rows.map((r) => ({ ...r, pending_check_count: pending.get(Number(r.id)) ?? 0 })),
  };
}

export function listEntitiesWithCounts(args: ListEntitiesArgs = {}): MultiSectionResult {
  const db = getReadonlyDb();
  const entities = listEntities(args);
  const limit = requirePositiveInteger('limit', args.limit ?? 100);
  const offset = Math.max(0, args.offset ?? 0);
  const filtered = entityListWhere(args);
  const total = decodeRow(
    COUNT_N,
    db.prepare(`SELECT COUNT(*) AS n FROM entities ${filtered.whereSql}`).get(filtered.params),
    'entities count',
  ).n;
  const untyped = entityListWhere(args, true);
  const byType = decodeRows(
    z.object({ type: z.string(), count: z.number() }),
    db
      .prepare(
        `SELECT type, COUNT(*) AS count FROM entities ${untyped.whereSql} GROUP BY type ORDER BY count DESC, type ASC`,
      )
      .all(untyped.params),
    'entities type counts',
  );
  const all = byType.reduce((sum, row) => sum + row.count, 0);
  return {
    sections: [
      { heading: 'Entities', table: entities },
      {
        heading: 'Entity page',
        table: {
          columns: ['limit', 'offset', 'total', 'has_more'],
          rows: [{ limit, offset, total, has_more: offset + entities.rows.length < total ? 1 : 0 }],
        },
      },
      {
        heading: 'Entity types',
        table: { columns: ['type', 'count'], rows: [{ type: 'all', count: all }, ...byType] },
      },
    ],
  };
}

const FRAGMENT_FLAG_COLUMN: Readonly<Record<string, string>> = {
  self: 'is_self',
  hearsay: 'is_hearsay',
  archival: 'is_archival',
  ai_generated: 'is_ai_generated',
};

export interface ListFragmentsArgs {
  sourceFlags?: string | null;
  since?: string | null;
  until?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
}

export function listFragments(args: ListFragmentsArgs = {}): QueryTable {
  const db = getReadonlyDb();
  const where: string[] = [];
  const params: Record<string, unknown> = {
    limit: requirePositiveInteger('limit', args.limit ?? 100),
    offset: Math.max(0, args.offset ?? 0),
  };
  if (args.sourceFlags) {
    const cols = args.sourceFlags
      .split(',')
      .map((s) => s.trim())
      .map((s) => FRAGMENT_FLAG_COLUMN[s])
      .filter((c): c is string => c !== undefined);
    if (cols.length > 0) {
      where.push(`(${cols.map((c) => `${c} = 1`).join(' OR ')})`);
    }
  }
  if (args.since) {
    where.push('conversation_date >= $since');
    params.since = args.since;
  }
  if (args.until) {
    where.push('conversation_date <= $until');
    params.until = args.until;
  }
  if (args.q) {
    where.push('raw_text LIKE $q');
    params.q = likeAround(args.q);
  }
  where.push(latestDraftVersionSql('id'));
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT f.id, substr(f.raw_text, 1, 150) AS text_preview, ${sourceFlagsCsvSql('f')} AS source_flags,
                      f.statement_status, f.conversation_date, f.created_at,
                      (SELECT COUNT(*) FROM statements s WHERE s.retracted_at IS NULL AND (s.fragment_id = f.id
                          OR s.fragment_id IN (SELECT o.fragment_id FROM draft_versions o JOIN draft_versions d
                                                 ON d.document_key = o.document_key WHERE d.fragment_id = f.id)))
                        AS statement_count,
                      (SELECT COUNT(*) FROM statements s WHERE s.fragment_id = f.id AND s.retracted_at IS NULL
                          AND s.kind IN ('happened','plan') AND s.occurrence_id IS NULL) AS ungrouped_count,
                      (SELECT COUNT(*) FROM clarification_requests cr
                        WHERE cr.status IN ('open','asked') AND EXISTS (
                          SELECT 1 FROM json_each(CASE WHEN json_valid(cr.source_fragment_ids) THEN cr.source_fragment_ids ELSE '[]' END)
                           WHERE CAST(value AS INTEGER) = f.id)) AS open_requests
               FROM (SELECT * FROM fragments ${whereSql}
                      ORDER BY conversation_date DESC, id DESC
                      LIMIT $limit OFFSET $offset) f
               ORDER BY f.conversation_date DESC, f.id DESC`;
  return runQuery(db, sql, params, [
    'id',
    'text_preview',
    'source_flags',
    'statement_status',
    'conversation_date',
    'created_at',
    'statement_count',
    'ungrouped_count',
    'open_requests',
  ]);
}

export interface ListObservationsArgs {
  targetType?: string | null;
  family?: string | null;
  aspect?: string | null;
  q?: string | null;
  since?: string | null;
  until?: string | null;
  source?: string | null;
  limit?: number;
  offset?: number;
}

function querySql(argv: string[]): QueryTable {
  const sql = (argv[0] ?? '').trim();
  if (sql.length === 0) {
    throw new Error('query-sql requires a SQL statement as the first argument');
  }
  const stripped = sql.replace(/^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)+/i, '').trimStart();
  if (!/^(select|with)\b/i.test(stripped)) {
    throw new Error('query-sql only allows a single read-only SELECT (or WITH ... SELECT)');
  }
  const db = getReadonlyDb();
  const stmt = db.prepare(sql);
  const rows = plainRows(stmt.all(), 'query-sql');
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  return { columns, rows };
}

function schemaOverview(): MultiSectionResult {
  const db = getReadonlyDb();
  const liveNames = `('entities','fragments','statements','statement_links','statement_rank_changes',
    'attributes','entity_names','entity_identity_links','entity_negations','occurrence_parents',
    'legacy_event_map','source_documents','pending_topics','clarification_requests','audit_log')`;
  const live = (prefix: string) =>
    `(${prefix}name IN ${liveNames} OR ${prefix}name GLOB 'check_*' OR ${prefix}name GLOB 'graph_*')`;
  const tables = runQuery(
    db,
    `SELECT name AS table_name
       FROM sqlite_master
      WHERE type IN ('table','view') AND ${live('')}
      ORDER BY name`,
    {},
    ['table_name'],
  );
  const columns = runQuery(
    db,
    `SELECT m.name AS table_name, p.name AS column_name, p.type AS column_type,
            p."notnull" AS not_null, p.pk AS is_primary_key
       FROM sqlite_master m
       JOIN pragma_table_info(m.name) p
      WHERE m.type IN ('table','view') AND ${live('m.')}
      ORDER BY m.name, p.cid`,
    {},
    ['table_name', 'column_name', 'column_type', 'not_null', 'is_primary_key'],
  );
  return {
    sections: [
      { heading: 'tables', table: tables },
      { heading: 'columns', table: columns },
    ],
  };
}

export const QUERIES_OPS: Record<string, (argv: string[]) => QueryTable | MultiSectionResult> = {
  'query-sql': (argv) => querySql(argv),
  schema: () => schemaOverview(),
  'list-entities': (argv) => {
    const f = parseFlagArgs(argv);
    const withCounts = f['with-counts'];
    if (withCounts !== undefined && withCounts !== '0' && withCounts !== '1')
      throw new ChronicleInvalidInputError('with-counts must be 0 or 1');
    const withChecks = f['with-checks'];
    if (withChecks !== undefined && withChecks !== '0' && withChecks !== '1')
      throw new ChronicleInvalidInputError('with-checks must be 0 or 1');
    const includeOccurrences = f['include-occurrences'];
    if (includeOccurrences !== undefined && includeOccurrences !== '0' && includeOccurrences !== '1')
      throw new ChronicleInvalidInputError('include-occurrences must be 0 or 1');
    const args = {
      type: f.type,
      q: f.q,
      limit: f.limit ? Number(f.limit) : undefined,
      offset: f.offset ? Number(f.offset) : undefined,
      withChecks: withChecks === '1',
      includeOccurrences: includeOccurrences === '1',
    };
    return withCounts === '1' ? listEntitiesWithCounts(args) : listEntities(args);
  },
  'list-fragments': (argv) => {
    const f = parseFlagArgs(argv);
    return listFragments({
      sourceFlags: f['source-type'],
      since: f.since,
      until: f.until,
      q: f.q,
      limit: f.limit ? Number(f.limit) : undefined,
      offset: f.offset ? Number(f.offset) : undefined,
    });
  },
  'query-fragment-batches': (argv) => queryFragmentBatches({ minutes: argv[0] ? Number(argv[0]) : undefined }),
  search: (argv) => {
    if (!argv[0]) throw new Error('keyword required');
    return search({ keyword: argv[0] });
  },
  'query-dormant-entities': (argv) => queryDormantEntities({ days: argv[0] ? Number(argv[0]) : 30 }),
  'query-pending-topics': (argv) => queryPendingTopics({ status: argv[0] || 'pending' }),
  'query-clarification-requests': (argv) =>
    queryClarificationRequests({
      mode: (argv[0] as ClarificationMode) || 'open',
      limit: argv[1] ? Number(argv[1]) : 10,
      nowIso: argv[2] || nowIso(),
    }),
  'clarification-requests-panel': (argv) => {
    const withTotal = argv[5] || undefined;
    if (withTotal !== undefined && withTotal !== '0' && withTotal !== '1')
      throw new ChronicleInvalidInputError('with-total must be 0 or 1');
    const args: ClarificationPanelArgs = {
      status: (argv[0] as ClarificationPanelStatus) || 'all',
      limit: argv[1] ? Number(argv[1]) : 200,
      offset: argv[2] ? Number(argv[2]) : 0,
      id: argv[3] ? Number(argv[3]) : undefined,
      record: argv[4] ? parseRecordArg(argv[4]) : undefined,
      keyword: argv[6] || undefined,
      requestType: argv[7] || undefined,
      risk: argv[8] || undefined,
    };
    return withTotal === '1' ? clarificationRequestsPanelWithTotal(args) : clarificationRequestsPanel(args);
  },
  'query-source-documents': (argv) => {
    const f = parseFlagArgs(argv);
    return querySourceDocuments({ type: f.type, since: f.since, publication: f.publication });
  },
  'search-sources': (argv) => {
    if (!argv[0]) throw new Error('keyword required');
    return searchSources({ keyword: argv[0] });
  },
  'audit-history': (argv) => {
    if (!argv[0]) throw new Error('table required');
    if (!argv[1]) throw new Error('row_id required');
    return auditHistory({ table: argv[0], rowId: argv[1] });
  },
  'audit-today': (argv) => auditToday({ actor: argv[0] || null }),
  'audit-recent': (argv) => {
    const f = parseFlagArgs(argv);
    return auditRecent({ limit: f.limit ? Number(f.limit) : 50, offset: f.offset ? Number(f.offset) : 0 });
  },
  'audit-check': () => auditCheck(),
  'query-places': (argv) => {
    const f = parseFlagArgs(argv);
    return queryPlaces({ minCount: f['min-count'] ? Number(f['min-count']) : 1 });
  },
};
