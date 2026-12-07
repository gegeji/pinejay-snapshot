import type Database from 'better-sqlite3';

import { draftVersionForFragment, latestDraftVersion, listDraftVersions } from './draft-versions.js';
import { getReadonlyDb } from './connection.js';
import { ChronicleInvalidInputError, pageParam as page, requirePositiveInteger } from './helpers.js';
import { lowerBound, upperBound, STATEMENT_KINDS, STATEMENT_RANKS } from './statements.js';
import type { ViewResult } from './views.js';

type Filter = Record<string, unknown>;

function id(raw: unknown, name: string): number {
  if (typeof raw !== 'number' && typeof raw !== 'string')
    throw new ChronicleInvalidInputError(`${name} must be a positive integer`);
  const value = requirePositiveInteger(name, raw);
  if (!Number.isSafeInteger(value)) throw new ChronicleInvalidInputError(`${name} must be a safe integer`);
  return value;
}

function date(raw: unknown, name: string): string {
  if (typeof raw !== 'string' || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(raw))
    throw new ChronicleInvalidInputError(`${name} must be YYYY[-MM[-DD]]`);
  const day = lowerBound(raw);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day)
    throw new ChronicleInvalidInputError(`${name} must be a valid date`);
  return raw;
}

export function parsePanelReadFilter(raw: string | undefined): Filter {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? '{}');
  } catch {
    throw new ChronicleInvalidInputError('filter must be a JSON object');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ChronicleInvalidInputError('filter must be a JSON object');
  return value as Filter;
}

const FROM = `FROM statements s
  JOIN entities subj ON subj.id = s.subject_id
  LEFT JOIN entities obj ON obj.id = s.object_id
  LEFT JOIN entities holder ON holder.id = s.holder_id
  LEFT JOIN entities occurrence ON occurrence.id = s.occurrence_id`;
const SELECT = `SELECT s.*, subj.display_name AS subject, obj.display_name AS object,
  holder.display_name AS holder, occurrence.display_name AS occurrence_title ${FROM}`;

function displayed(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    display: { subject: row.subject, object: row.object, holder: row.holder, occurrence: row.occurrence_title },
    span: { start: row.span_start, end: row.span_end },
    source_fragment: { id: row.fragment_id, href: `/m/chronicle/fragment/${row.fragment_id}` },
  };
}

export function listStatements(filter: Filter, db: Database.Database = getReadonlyDb()): ViewResult {
  const allowed = new Set([
    'kind',
    'q',
    'entity_id',
    'occurrence_id',
    'holder_id',
    'since',
    'until',
    'rank',
    'retracted',
    'include_retracted',
    'limit',
    'offset',
  ]);
  for (const key of Object.keys(filter)) {
    if (!allowed.has(key)) throw new ChronicleInvalidInputError(`filter ${key} is not allowed`);
  }
  for (const key of ['retracted', 'include_retracted'] as const) {
    if (filter[key] !== undefined && typeof filter[key] !== 'boolean')
      throw new ChronicleInvalidInputError(`${key} must be a boolean`);
  }
  if (
    filter.retracted !== undefined &&
    filter.include_retracted !== undefined &&
    filter.retracted !== filter.include_retracted
  )
    throw new ChronicleInvalidInputError('retracted and include_retracted must agree');
  const includeRetracted = (filter.retracted ?? filter.include_retracted ?? false) as boolean;
  const where = includeRetracted ? ['1 = 1'] : ['s.retracted_at IS NULL'];
  const params: Record<string, string | number> = {};
  let kindClause: string | null = null;
  for (const key of ['kind', 'rank'] as const) {
    if (filter[key] === undefined) continue;
    const values: readonly string[] = key === 'kind' ? STATEMENT_KINDS : STATEMENT_RANKS;
    if (typeof filter[key] !== 'string' || !values.includes(filter[key]))
      throw new ChronicleInvalidInputError(`${key} must be one of ${values.join(', ')}`);
    params[key] = filter[key];
    if (key === 'kind') kindClause = 's.kind = $kind';
    else where.push(`s.${key} = $${key}`);
  }
  for (const key of ['entity_id', 'occurrence_id', 'holder_id'] as const) {
    if (filter[key] === undefined) continue;
    params[key] = id(filter[key], key);
    where.push(key === 'entity_id' ? '(s.subject_id = $entity_id OR s.object_id = $entity_id)' : `s.${key} = $${key}`);
  }
  if (filter.q !== undefined) {
    if (typeof filter.q !== 'string') throw new ChronicleInvalidInputError('q must be a string');
    params.q = `%${filter.q.replace(/[\\%_]/g, '\\$&')}%`;
    where.push("(s.content LIKE $q ESCAPE '\\' OR s.excerpt LIKE $q ESCAPE '\\')");
  }
  if (filter.since !== undefined) {
    params.since = lowerBound(date(filter.since, 'since'));
    where.push('s.said_at >= $since');
  }
  if (filter.until !== undefined) {
    params.until = upperBound(date(filter.until, 'until'));
    where.push('s.said_at <= $until');
  }
  if (params.since && params.until && params.since > params.until)
    throw new ChronicleInvalidInputError('since must not be after until');
  const limit = page(filter.limit, 'limit', 50, 1, 200);
  const offset = page(filter.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const otherFilters = where.join(' AND ');
  const clause = kindClause ? `${otherFilters} AND ${kindClause}` : otherFilters;
  const { kind: _kind, ...countParams } = params;
  const grouped = db
    .prepare(`SELECT s.kind AS kind, COUNT(*) AS n ${FROM} WHERE ${otherFilters} GROUP BY s.kind`)
    .all(countParams) as Array<{ kind: string; n: number }>;
  const kindCounts: Record<string, number> = { all: 0, ...Object.fromEntries(STATEMENT_KINDS.map((k) => [k, 0])) };
  for (const row of grouped) {
    kindCounts[row.kind] = row.n;
    kindCounts.all += row.n;
  }
  const total = typeof params.kind === 'string' ? (kindCounts[params.kind] ?? 0) : kindCounts.all;
  const rows = db
    .prepare(`${SELECT} WHERE ${clause} ORDER BY s.said_at DESC, s.id DESC LIMIT $limit OFFSET $offset`)
    .all({ ...params, limit, offset }) as Record<string, unknown>[];
  return {
    view: 'statements',
    rows: rows.map(displayed),
    total,
    kind_counts: kindCounts,
    limit,
    offset,
    include_retracted: includeRetracted,
  };
}

export function viewFragment(filter: Filter, db: Database.Database = getReadonlyDb()): ViewResult {
  const fragmentId = id(filter.fragment_id, 'fragment_id');
  const fragment = db
    .prepare(
      `SELECT id, raw_text, conversation_date AS said_at, created_at,
    source_message_ids, is_self, is_hearsay, is_archival, is_ai_generated, statement_status, statement_note
    FROM fragments WHERE id = ?`,
    )
    .get(fragmentId) as Record<string, unknown> | undefined;
  if (!fragment) throw new Error(`fragment ${fragmentId} not found`);
  const statements = db
    .prepare(`${SELECT} WHERE s.fragment_id = ? ORDER BY s.span_start, s.id`)
    .all(fragmentId) as Record<string, unknown>[];
  const references = db
    .prepare(
      `SELECT l.id, l.kind, l.note, l.from_id, l.to_id,
    a.fragment_id AS from_fragment_id, a.content AS from_content, a.said_at AS from_said_at,
    a.retracted_at AS from_retracted_at, b.fragment_id AS to_fragment_id, b.content AS to_content,
    b.said_at AS to_said_at, b.retracted_at AS to_retracted_at
    FROM statement_links l JOIN statements a ON a.id = l.from_id JOIN statements b ON b.id = l.to_id
    WHERE a.fragment_id = ? OR b.fragment_id = ? ORDER BY l.id`,
    )
    .all(fragmentId, fragmentId) as Record<string, unknown>[];
  const documents = db
    .prepare(
      `SELECT id, title, author, publication, original_date, document_type, url,
    metadata, created_at FROM source_documents WHERE source_fragment_id = ? ORDER BY id`,
    )
    .all(fragmentId);
  const draft = draftVersionForFragment(db, fragmentId);
  return {
    view: 'fragment',
    fragment,
    draft: draft
      ? {
          document_key: draft.document_key,
          version: draft.version,
          latest_version: latestDraftVersion(db, draft.document_key)?.version ?? draft.version,
          title: draft.title,
          versions: listDraftVersions(db, draft.document_key).map((v) => ({
            version: v.version,
            fragment_id: v.fragment_id,
            committed_at: v.committed_at,
          })),
        }
      : null,
    source: { documents },
    statements: statements.map(displayed),
    references: references.map((r) => ({
      ...r,
      from_href: `/m/chronicle/fragment/${r.from_fragment_id}#statement-${r.from_id}`,
      to_href: `/m/chronicle/fragment/${r.to_fragment_id}#statement-${r.to_id}`,
    })),
  };
}

export function viewStatement(filter: Filter, db: Database.Database = getReadonlyDb()): ViewResult {
  const statementId = id(filter.statement_id, 'statement_id');
  const statement = db.prepare(`${SELECT} WHERE s.id = ?`).get(statementId) as Record<string, unknown> | undefined;
  if (!statement) throw new Error(`statement ${statementId} not found`);
  const links = db
    .prepare(
      `SELECT l.id, l.kind, l.note, l.from_id, l.to_id, l.created_by, l.created_at,
    a.fragment_id AS from_fragment_id, a.rank AS from_rank, a.retracted_at AS from_retracted_at,
    b.fragment_id AS to_fragment_id, b.rank AS to_rank, b.retracted_at AS to_retracted_at
    FROM statement_links l JOIN statements a ON a.id = l.from_id JOIN statements b ON b.id = l.to_id
    WHERE l.from_id = ? OR l.to_id = ? ORDER BY l.id`,
    )
    .all(statementId, statementId);
  const rankChanges = db
    .prepare(
      `SELECT id, old_rank, new_rank, basis_statement_id, basis_clarification_id,
    effective_at, changed_by, changed_at, reason
    FROM statement_rank_changes WHERE statement_id = ? ORDER BY id`,
    )
    .all(statementId);
  return { view: 'statement', statement: displayed(statement), links, rank_changes: rankChanges };
}

export function resolveLegacyEvent(filter: Filter, db: Database.Database = getReadonlyDb()): ViewResult {
  const eventId = id(filter.legacy_event_id, 'legacy_event_id');
  const mappings = db.prepare('SELECT * FROM legacy_event_map WHERE event_id = ? ORDER BY id').all(eventId) as Array<
    Record<string, unknown>
  >;
  if (!mappings.length) throw new Error(`legacy event mapping ${eventId} not found`);
  const targets = mappings.map((mapping) => {
    if (mapping.target_id === null) return { ...mapping, resolved_target_id: null };
    let at = mapping.target_id as number;
    const seen = new Set<number>();
    for (;;) {
      if (seen.has(at)) throw new ChronicleInvalidInputError(`legacy event ${eventId} has a merge cycle`);
      seen.add(at);
      const entity = db.prepare('SELECT id, type, display_name, merged_into FROM entities WHERE id = ?').get(at) as
        { id: number; type: string; display_name: string; merged_into: number | null } | undefined;
      if (!entity) throw new Error(`mapped entity ${at} not found`);
      if (entity.merged_into === null) return { ...mapping, resolved_target_id: entity.id, entity };
      at = entity.merged_into;
    }
  });
  return { view: 'legacy-event-resolution', legacy_event_id: eventId, targets };
}

export const PANEL_READ_OPS: Record<string, (argv: string[]) => ViewResult> = {
  'list-statements': (argv) => listStatements(parsePanelReadFilter(argv[0])),
  'view-statement': (argv) => viewStatement(parsePanelReadFilter(argv[0])),
  'view-fragment': (argv) => viewFragment(parsePanelReadFilter(argv[0])),
  'resolve-legacy-event': (argv) => resolveLegacyEvent(parsePanelReadFilter(argv[0])),
};
