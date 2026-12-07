import type { Database } from 'better-sqlite3';

import type {
  ChronicleClarificationCategory,
  ChronicleClarificationLean,
  ChronicleClarificationList,
  ChronicleClarificationListRow,
  ChronicleClarificationSegment,
  ChronicleClarificationTitle,
} from '../../../shared/contracts/shared/chronicle-wire.js';
import {
  CHRONICLE_CLARIFICATION_CATEGORIES,
  CHRONICLE_CLARIFICATION_SEGMENTS,
} from '../../../shared/contracts/shared/chronicle-wire.js';
import { requestGroup, requestPair, requestStatement } from './check-answers.js';
import { categoryRules, checkViewsOf, checkViewStatus } from './check-views.js';
import { getReadonlyDb } from './connection.js';
import {
  ChronicleInvalidInputError,
  legacyEventIds,
  mentionsLegacyEventSql,
  nowIso,
  requestAboutEntitySql,
} from './helpers.js';

export const ADJUDICATED_TYPES: ReadonlySet<string> = new Set([
  'correction_target',
  'relation_conflict',
  'date_conflict',
  'ownership_conflict',
  'entity_merge',
  'person_name',
  'person_gender',
  'source_flag_reclassify',
]);

const jsonField = (column: string, path: string) =>
  `json_extract(CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END, '${path}')`;

export function pendingAdjudicationSql(alias: string, nowParam: string): string {
  const types = [...ADJUDICATED_TYPES].map((t) => `'${t}'`).join(', ');
  return `(${alias}.status = 'open'
      AND COALESCE(${jsonField(`${alias}.resolution_note`, '$.kind')}, '') != 'panel-answer'
      AND ${alias}.request_type IN (${types})
      AND COALESCE(${jsonField(`${alias}.context`, '$.finding_case_id')}, '') = ''
      AND ${alias}.next_ask_after IS NOT NULL
      AND ${alias}.next_ask_after > ${nowParam})`;
}

const CLOSED = `('resolved','dismissed','user_unknown')`;

function segmentSql(segment: ChronicleClarificationSegment, alias: string, nowParam: string): string {
  switch (segment) {
    case 'decide':
      return `(${alias}.status IN ('open','asked') AND NOT ${pendingAdjudicationSql(alias, nowParam)})`;
    case 'checking':
      return pendingAdjudicationSql(alias, nowParam);
    case 'handled':
      return `(${alias}.status IN ${CLOSED})`;
  }
}

export function decideRequestIds(db: Database, now: string = nowIso()): number[] {
  return (
    db
      .prepare(`SELECT id FROM clarification_requests cr WHERE ${segmentSql('decide', 'cr', '$now')} ORDER BY id`)
      .all({ now }) as Array<{ id: number }>
  ).map((r) => r.id);
}

interface ListRow {
  id: number;
  request_type: string;
  status: string;
  question: string;
  context: string | null;
  related_entity_ids: string | null;
  related_targets: string | null;
  source_fragment_ids: string | null;
  resolution_note: string | null;
  created_at: string | null;
  asked_count: number | null;
}

function parseObject(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function idArray(raw: string | null | undefined): number[] {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  } catch {
    return [];
  }
}

function positiveId(value: unknown): number | null {
  const n = Number(value);
  return typeof value !== 'boolean' && value !== null && value !== '' && Number.isSafeInteger(n) && n > 0 ? n : null;
}

export interface CategoryFacts {
  requestType: string;
  context: Record<string, unknown>;
  aboutGroup: boolean;
}

const SYSTEM_CHECK_CATEGORY: Readonly<Record<string, ChronicleClarificationCategory>> = {
  holder: 'wrong_holder',
  time: 'date',
  identity: 'same_person',
  reference: 'who',
  contradiction: 'contradiction',
  correction: 'contradiction',
};

export function clarificationCategory({
  requestType,
  context,
  aboutGroup,
}: CategoryFacts): ChronicleClarificationCategory {
  switch (requestType) {
    case 'system_check':
      return SYSTEM_CHECK_CATEGORY[String(context.aspect)] ?? 'unsupported';
    case 'correction_target':
      return context.first_category === 'wrong_holder' || context.review_verdict === 'wrong_holder'
        ? 'wrong_holder'
        : 'unsupported';
    case 'source_flag_reclassify':
      return 'wrong_holder';
    case 'person_name':
      return aboutGroup ? 'group' : 'who';
    case 'entity_merge':
    case 'person_merge':
      return 'same_person';
    case 'relation_conflict':
      return 'relation';
    case 'date_conflict':
      return 'date';
    case 'narrative_conflict':
    case 'ownership_conflict':
    case 'organization_identity':
      return 'contradiction';
    default:
      return 'other';
  }
}

function contextGroupId(context: Record<string, unknown>): number | null {
  return positiveId(context.group_id);
}

export function categoryOf(
  db: Database,
  row: Pick<ListRow, 'request_type' | 'context' | 'related_entity_ids'>,
): ChronicleClarificationCategory {
  const context = parseObject(row.context);
  const aboutGroup =
    row.request_type === 'person_name' && (contextGroupId(context) !== null || requestGroup(db, row) !== null);
  return clarificationCategory({ requestType: row.request_type, context, aboutGroup });
}

export function clarificationLean(
  row: Pick<ListRow, 'context' | 'resolution_note'>,
): ChronicleClarificationLean | null {
  const note = parseObject(row.resolution_note);
  if (note.kind === 'panel-answer' && typeof note.text === 'string' && note.text.trim()) {
    return { kind: 'answered', text: note.text.trim() };
  }
  const context = parseObject(row.context);
  const first = context.first_category;
  const review = context.review_verdict;
  if (typeof first === 'string' && first && typeof review === 'string' && review) {
    return first === review ? { kind: 'models-agree', verdict: first } : { kind: 'models-disagree', first, review };
  }
  return null;
}

function entityName(db: Database, id: number): string | null {
  const row = db.prepare('SELECT display_name FROM entities WHERE id = ? AND merged_into IS NULL').get(id) as
    { display_name: string | null } | undefined;
  return row?.display_name?.trim() || null;
}

function namedEntities(db: Database, row: ListRow, types: string[]): string[] {
  const ids = new Set(idArray(row.related_entity_ids));
  try {
    const targets: unknown = row.related_targets ? JSON.parse(row.related_targets) : [];
    if (Array.isArray(targets)) {
      for (const t of targets) {
        const target = t as Record<string, unknown>;
        const id = positiveId(target.id);
        if (id !== null && (target.type === 'entity' || target.type === 'occurrence')) ids.add(id);
      }
    }
  } catch {}
  if (ids.size === 0) return [];
  const list = [...ids];
  const found = db
    .prepare(
      `SELECT id, display_name FROM entities
        WHERE id IN (${list.map(() => '?').join(',')}) AND merged_into IS NULL
          AND type IN (${types.map(() => '?').join(',')})`,
    )
    .all(...list, ...types) as Array<{ id: number; display_name: string | null }>;
  const byId = new Map(found.map((e) => [e.id, e.display_name?.trim() ?? '']));
  return list.map((id) => byId.get(id) ?? '').filter(Boolean);
}

function eventTitles(db: Database, row: ListRow): string[] {
  const ids = legacyEventIds(row.related_targets);
  if (ids.length === 0) return [];
  const found = db
    .prepare(
      `SELECT event_id AS id, MAX(title) AS title FROM legacy_event_map
        WHERE event_id IN (${ids.map(() => '?').join(',')}) GROUP BY event_id`,
    )
    .all(...ids) as Array<{ id: number; title: string | null }>;
  const byId = new Map(found.map((e) => [e.id, e.title?.trim() ?? '']));
  return ids.map((id) => byId.get(id) ?? '').filter(Boolean);
}

function fragmentOpening(db: Database, row: ListRow): string | null {
  const [id] = idArray(row.source_fragment_ids);
  if (id === undefined) return null;
  const found = db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(id) as
    { raw_text: string | null } | undefined;
  const text = found?.raw_text?.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 80) : null;
}

const titleText = (t: ChronicleClarificationTitle) => (t.kind === 'pair' ? t.names.join(' ') : t.text);

const names = (list: string[]): ChronicleClarificationTitle | null =>
  list.length >= 2
    ? { kind: 'pair', names: [list[0]!, list[1]!] }
    : list.length === 1
      ? { kind: 'text', text: list[0]! }
      : null;

function titleOf(db: Database, row: ListRow, category: ChronicleClarificationCategory): ChronicleClarificationTitle {
  const context = parseObject(row.context);
  const fallback: ChronicleClarificationTitle = { kind: 'question', text: row.question };
  const statement = requestStatement(db, row);
  if (statement?.content.trim()) return { kind: 'text', text: statement.content.trim() };
  if (typeof context.statement_content === 'string' && context.statement_content.trim()) {
    return { kind: 'text', text: context.statement_content.trim() };
  }
  switch (category) {
    case 'group': {
      const id = contextGroupId(context) ?? requestGroup(db, row);
      const name = id === null ? null : entityName(db, id);
      return name ? { kind: 'text', text: name } : fallback;
    }
    case 'who': {
      const people = namedEntities(db, row, ['person']);
      return people.length === 1 ? { kind: 'text', text: people[0]! } : fallback;
    }
    case 'same_person': {
      const pair = requestPair(db, row);
      const pairNames = pair ? pair.map((id) => entityName(db, id)).filter((n): n is string => Boolean(n)) : [];
      return pairNames.length === 2 ? { kind: 'pair', names: [pairNames[0]!, pairNames[1]!] } : fallback;
    }
    case 'relation':
      return names(namedEntities(db, row, ['occurrence'])) ?? names(eventTitles(db, row)) ?? fallback;
    case 'wrong_holder': {
      if (row.request_type !== 'source_flag_reclassify') return fallback;
      const opening = fragmentOpening(db, row);
      return opening ? { kind: 'text', text: opening } : fallback;
    }
    case 'other': {
      if (row.request_type === 'person_gender') {
        const people = namedEntities(db, row, ['person']);
        return people.length === 1 ? { kind: 'text', text: people[0]! } : fallback;
      }
      if (row.request_type === 'person_relation') {
        const pairNames = namedEntities(db, row, ['person', 'organization', 'place', 'concept', 'group']);
        return pairNames.length === 2 ? { kind: 'pair', names: [pairNames[0]!, pairNames[1]!] } : fallback;
      }
      return fallback;
    }
    case 'contradiction':
      if (row.request_type === 'ownership_conflict') {
        return (
          names(namedEntities(db, row, ['occurrence']).slice(0, 1)) ??
          names(eventTitles(db, row).slice(0, 1)) ??
          fallback
        );
      }
      return fallback;
    default:
      return fallback;
  }
}

export interface ClarificationListArgs {
  segment: ChronicleClarificationSegment;
  category?: ChronicleClarificationCategory;
  limit?: number;
  offset?: number;
  record?: { kind: 'entity' | 'event' | 'fragment'; id: number };
  q?: string;
  label?: string;
  now?: string;
}

const MAX_LIMIT = 200;

function recordSql(kind: 'entity' | 'event' | 'fragment', alias: string, param: string): string {
  if (kind === 'entity') return requestAboutEntitySql(alias, param);
  if (kind === 'event') return mentionsLegacyEventSql(alias, param);
  return `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${alias}.source_fragment_ids) THEN ${alias}.source_fragment_ids ELSE '[]' END) WHERE CAST(value AS INTEGER) = ${param})`;
}

function groupOrder(
  a: { category: ChronicleClarificationCategory; label: string | null; total: number },
  b: typeof a,
): number {
  const rest = (g: typeof a) => g.category === 'other' && g.label === null;
  if (rest(a) !== rest(b)) return rest(a) ? 1 : -1;
  if (a.total !== b.total) return b.total - a.total;
  return (
    CHRONICLE_CLARIFICATION_CATEGORIES.indexOf(a.category) - CHRONICLE_CLARIFICATION_CATEGORIES.indexOf(b.category)
  );
}

export function clarificationList(
  args: ClarificationListArgs,
  db: Database = getReadonlyDb(),
): ChronicleClarificationList {
  const { segment, category } = args;
  if (!CHRONICLE_CLARIFICATION_SEGMENTS.includes(segment)) {
    throw new ChronicleInvalidInputError(`segment must be one of ${CHRONICLE_CLARIFICATION_SEGMENTS.join(', ')}`);
  }
  if (category !== undefined && !CHRONICLE_CLARIFICATION_CATEGORIES.includes(category)) {
    throw new ChronicleInvalidInputError(`category must be one of ${CHRONICLE_CLARIFICATION_CATEGORIES.join(', ')}`);
  }
  const limit = args.limit ?? 3;
  const offset = args.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new ChronicleInvalidInputError(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new ChronicleInvalidInputError('offset must be a non-negative integer');
  const now = args.now ?? nowIso();
  const params: Record<string, unknown> = { now };
  let filter = '1 = 1';
  if (args.record) {
    if (!Number.isSafeInteger(args.record.id) || args.record.id <= 0) {
      throw new ChronicleInvalidInputError('record id must be a positive integer');
    }
    filter = recordSql(args.record.kind, 'cr', '$record_id');
    params.record_id = args.record.id;
  }

  const counts = Object.fromEntries(
    CHRONICLE_CLARIFICATION_SEGMENTS.map((s) => [
      s,
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM clarification_requests cr WHERE ${filter} AND ${segmentSql(s, 'cr', '$now')}`,
          )
          .get(params) as { n: number }
      ).n,
    ]),
  ) as Record<ChronicleClarificationSegment, number>;

  const rows = db
    .prepare(
      `SELECT cr.id, cr.request_type, cr.status, cr.question, cr.context, cr.related_entity_ids,
              cr.related_targets, cr.source_fragment_ids, cr.resolution_note, cr.created_at, cr.asked_count
         FROM clarification_requests cr
        WHERE ${filter} AND ${segmentSql(segment, 'cr', '$now')}
        ORDER BY datetime(cr.created_at) DESC, cr.id DESC`,
    )
    .all(params) as ListRow[];

  const views = checkViewsOf(
    db,
    rows.map((r) => r.id),
  );
  const generated = (row: ListRow) => {
    const v = views.get(row.id);
    return v && v.basis !== null && v.category ? v : null;
  };
  const rules = categoryRules(db);
  const promoted = new Set(rules.filter((r) => r.action === 'promote').map((r) => r.label));
  const merged = new Map(rules.filter((r) => r.action === 'merge' && r.category).map((r) => [r.label, r.category!]));
  const placed = (row: ListRow): { category: ChronicleClarificationCategory; label: string | null } => {
    const view = generated(row);
    const c = (view?.category as ChronicleClarificationCategory | undefined) ?? categoryOf(db, row);
    const custom = c === 'other' ? (view?.custom_label ?? null) : null;
    if (custom && merged.has(custom)) return { category: merged.get(custom)!, label: null };
    return { category: c, label: custom };
  };
  const q = args.q?.trim().toLowerCase() ?? '';
  const matches = (row: ListRow, c: ChronicleClarificationCategory) => {
    if (!q) return true;
    const view = generated(row);
    const title = view?.object_title ?? titleText(titleOf(db, row, c));
    const refs = (() => {
      try {
        return (JSON.parse(view?.refs ?? '[]') as unknown[]).map(Number);
      } catch {
        return [];
      }
    })();
    const names = [
      ...namedEntities(db, row, ['person', 'group', 'organization', 'place', 'occurrence']),
      ...refs.map((id) => entityName(db, id) ?? ''),
    ];
    return [title, row.question, ...names].some((t) => t.toLowerCase().includes(q));
  };

  const byGroup = new Map<
    string,
    { category: ChronicleClarificationCategory; label: string | null; list: ListRow[] }
  >();
  const customLabels = new Map<string, number>();
  for (const row of rows) {
    const { category: c, label: custom } = placed(row);
    if (!matches(row, c)) continue;
    const label = custom && promoted.has(custom) ? custom : null;
    const key = `${c}\u0000${label ?? ''}`;
    const group = byGroup.get(key) ?? { category: c, label, list: [] };
    group.list.push(row);
    byGroup.set(key, group);
    if (custom && !label) customLabels.set(custom, (customLabels.get(custom) ?? 0) + 1);
  }

  const toRow = (row: ListRow, c: ChronicleClarificationCategory): ChronicleClarificationListRow => {
    const view = generated(row);
    const tendency = view?.tendency && checkViewStatus(db, row, view) === 'ready' ? view.tendency : null;
    const custom = placed(row).label;
    return {
      id: row.id,
      requestType: row.request_type,
      status: row.status,
      category: c,
      title: view?.object_title ? { kind: 'text', text: view.object_title } : titleOf(db, row, c),
      lean: tendency ? { kind: 'view', text: tendency } : clarificationLean(row),
      ...(custom ? { customLabel: custom } : {}),
      createdAt: row.created_at,
      askedCount: Number(row.asked_count) || 0,
    };
  };

  const wanted = (g: { category: ChronicleClarificationCategory; label: string | null }) =>
    category === undefined || (g.category === category && (category !== 'other' || g.label === (args.label || null)));
  const groups = [...byGroup.values()]
    .filter(wanted)
    .map(({ category: c, label, list }) => ({ category: c, label, total: list.length, list }))
    .sort(groupOrder)
    .map(({ category: c, label, total, list }) => {
      const start = category === undefined ? 0 : offset;
      const rows = list.slice(start, start + limit).map((row) => toRow(row, c));
      const base = { category: c, ...(label ? { label } : {}), total, offset: start, rows };
      if (c !== 'other' || label || customLabels.size === 0) return base;
      const labels = [...customLabels].map(([l, n]) => ({ label: l, total: n }));
      return { ...base, customLabels: labels.sort((a, b) => b.total - a.total) };
    });

  return { view: 'clarification-list', segment, now, counts, ...(q ? { q: args.q!.trim() } : {}), groups };
}

function parseRecord(arg: string | undefined): ClarificationListArgs['record'] {
  if (!arg) return undefined;
  const m = /^(entity|event|fragment):(\d+)$/.exec(arg);
  if (!m) throw new ChronicleInvalidInputError('record must be entity:<id>, event:<id> or fragment:<id>');
  return { kind: m[1] as 'entity' | 'event' | 'fragment', id: Number(m[2]) };
}

function oneOf<T extends string>(values: readonly T[], value: string | undefined, name: string): T | undefined {
  if (!value) return undefined;
  const found = values.find((v) => v === value);
  if (!found) throw new ChronicleInvalidInputError(`${name} must be one of ${values.join(', ')}`);
  return found;
}

export const CLARIFICATION_LIST_QUERY_OPS = {
  'clarification-list': (argv: string[]) =>
    clarificationList({
      segment: oneOf(CHRONICLE_CLARIFICATION_SEGMENTS, argv[0] || 'decide', 'segment')!,
      category: oneOf(CHRONICLE_CLARIFICATION_CATEGORIES, argv[1], 'category'),
      limit: argv[2] ? Number(argv[2]) : undefined,
      offset: argv[3] ? Number(argv[3]) : undefined,
      record: parseRecord(argv[4]),
      q: argv[5] || undefined,
      label: argv[6] || undefined,
    }),
};
