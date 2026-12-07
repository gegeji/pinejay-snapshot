import { createHash } from 'node:crypto';

import type { Database } from 'better-sqlite3';

import { snapshotById, writeAudit } from './audit.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { applyDraftSchema, draftStatementSpanError } from './draft-versions.js';
import { applyEntitySummarySchema } from './entity-summaries.js';
import { applyRowFingerprintSchema } from './row-fingerprints.js';
import { applyStatementFingerprintSchema } from './statement-fingerprints.js';
import { assertNoForeignClaim, releaseFragmentClaims } from './fragment-claims.js';
import { applyGraphViews } from './graph.js';
import { auditReason, ChronicleInvalidInputError, nowIso } from './helpers.js';
import type { QueryTable } from './types.js';

export const STATEMENT_KINDS = ['fact', 'happened', 'view', 'plan'] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];

export const STATEMENT_RANKS = ['preferred', 'normal', 'deprecated'] as const;
export type StatementRank = (typeof STATEMENT_RANKS)[number];

export const STATEMENT_LINK_KINDS = ['corrects', 'retells', 'contradicts'] as const;

export const ENTITY_NAME_KINDS = ['name', 'address_term', 'asr_variant'] as const;

export interface AttributeSpec {
  key: string;
  label: string;
  valueType: 'entity' | 'date' | 'text';
  monthDay?: boolean;
  singleValued: boolean;
  changesOverTime?: boolean;
  objectTypes?: readonly string[];
  subjectSide?: string;
  objectSide?: string;
  description: string;
}

export const STATEMENT_ATTRIBUTES: readonly AttributeSpec[] = [
  { key: 'name', label: '名字', valueType: 'text', singleValued: false, description: '正式名字、昵称或别名' },
  {
    key: 'addressed_as',
    label: '称呼',
    valueType: 'text',
    singleValued: false,
    objectTypes: ['person', 'group'],
    objectSide: '称呼',
    description: '主体被怎么称呼，如“三姨”；宾语是用这个称呼的人，空着表示用户自己',
  },
  {
    key: 'misheard_as',
    label: '识别错字',
    valueType: 'text',
    singleValued: false,
    description: '语音识别把主体的名字写成了什么，如“乙闻”是“乙文”',
  },
  { key: 'gender', label: '性别', valueType: 'text', singleValued: true, description: '性别' },
  {
    key: 'birth_date',
    label: '出生日期',
    valueType: 'date',
    monthDay: true,
    singleValued: true,
    description: '出生日期；只知道月日时写 --MM-DD',
  },
  { key: 'death_date', label: '去世日期', valueType: 'date', singleValued: true, description: '去世日期' },
  {
    key: 'birth_order',
    label: '排行',
    valueType: 'text',
    singleValued: true,
    description: '在兄弟姐妹中的排行，如“老二”',
  },
  {
    key: 'parent_of',
    label: '父母',
    valueType: 'entity',
    singleValued: false,
    objectTypes: ['person'],
    subjectSide: '子女',
    objectSide: '父母',
    description: '主体是宾语的父或母',
  },
  {
    key: 'sibling_of',
    label: '兄弟姐妹',
    valueType: 'entity',
    singleValued: false,
    objectTypes: ['person'],
    subjectSide: '兄弟姐妹',
    objectSide: '兄弟姐妹',
    description: '父母未知时记录的兄弟姐妹关系；父母已知时由父母关系推出',
  },
  {
    key: 'spouse_of',
    label: '配偶',
    valueType: 'entity',
    singleValued: true,
    changesOverTime: true,
    objectTypes: ['person'],
    subjectSide: '配偶',
    objectSide: '配偶',
    description: '配偶，离婚或丧偶用有效期结束表达，不知道何时结束就标 ended',
  },
  {
    key: 'partner_of',
    label: '恋人',
    valueType: 'entity',
    singleValued: false,
    changesOverTime: true,
    objectTypes: ['person'],
    subjectSide: '恋人',
    objectSide: '恋人',
    description: '男女朋友或未婚伴侣，分手用有效期结束表达，不知道何时分手就标 ended；结婚后另写配偶',
  },
  {
    key: 'member_of',
    label: '成员',
    valueType: 'entity',
    singleValued: false,
    changesOverTime: true,
    objectTypes: ['group', 'organization'],
    subjectSide: '所属',
    objectSide: '成员',
    description: '主体属于宾语这个群体',
  },
  {
    key: 'lives_in',
    label: '住在',
    valueType: 'entity',
    singleValued: true,
    changesOverTime: true,
    objectTypes: ['place'],
    objectSide: '住在这里的人',
    description: '居住地',
  },
  {
    key: 'studied_at',
    label: '读书',
    valueType: 'entity',
    singleValued: false,
    changesOverTime: true,
    objectTypes: ['organization', 'place'],
    objectSide: '在这里读书的人',
    description: '就读的学校或机构',
  },
  {
    key: 'works_at',
    label: '工作',
    valueType: 'entity',
    singleValued: false,
    changesOverTime: true,
    objectTypes: ['organization', 'place'],
    objectSide: '在这里工作的人',
    description: '工作单位',
  },
  {
    key: 'occupation',
    label: '职业',
    valueType: 'text',
    singleValued: false,
    changesOverTime: true,
    description: '职业或职位',
  },
  {
    key: 'located_in',
    label: '发生地点',
    valueType: 'entity',
    singleValued: true,
    objectTypes: ['place'],
    objectSide: '在这里发生的事',
    description: '发生的事在哪里',
  },
  {
    key: 'fulfills',
    label: '计划兑现',
    valueType: 'entity',
    singleValued: true,
    objectTypes: ['occurrence'],
    objectSide: '兑现的计划',
    description: '计划兑现成了哪件实际发生的事',
  },
];

const NAME_KIND_BY_ATTRIBUTE: Readonly<Record<string, (typeof ENTITY_NAME_KINDS)[number]>> = {
  name: 'name',
  addressed_as: 'address_term',
  misheard_as: 'asr_variant',
};

export const ATTRIBUTE_BY_KEY: ReadonlyMap<string, AttributeSpec> = new Map(
  STATEMENT_ATTRIBUTES.map((a) => [a.key, a]),
);

export const USER_ENTITY_ID = 1;

export const UNKNOWN_HOLDER = 'unknown';

const HOST_ACTOR = 'host-statements';
const MAX_BATCH = 200;
const MAX_EXCERPT_CHARS = 600;

export const STATEMENT_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS attributes (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  value_type TEXT NOT NULL CHECK (value_type IN ('entity','date','text')),
  single_valued INTEGER NOT NULL CHECK (single_valued IN (0,1)),
  description TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS statements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fragment_id INTEGER NOT NULL REFERENCES fragments(id),
  span_start INTEGER NOT NULL,
  span_end INTEGER NOT NULL,
  excerpt TEXT NOT NULL,
  subject_id INTEGER NOT NULL REFERENCES entities(id),
  subject_as TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('fact','happened','view','plan')),
  attribute TEXT REFERENCES attributes(key),
  object_id INTEGER REFERENCES entities(id),
  object_as TEXT,
  value TEXT,
  content TEXT NOT NULL,
  occurrence_id INTEGER REFERENCES entities(id),
  valid_from TEXT,
  valid_to TEXT,
  ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0,1)),
  time_text TEXT,
  holder_id INTEGER REFERENCES entities(id),
  hedged INTEGER NOT NULL DEFAULT 0 CHECK (hedged IN (0,1)),
  said_at TEXT NOT NULL,
  rank TEXT NOT NULL DEFAULT 'normal' CHECK (rank IN ('preferred','normal','deprecated')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  retracted_at TEXT,
  retracted_reason TEXT,
  CHECK (span_end > span_start)
);
CREATE INDEX IF NOT EXISTS idx_statements_subject ON statements(subject_id, attribute);
CREATE INDEX IF NOT EXISTS idx_statements_fragment ON statements(fragment_id);
CREATE INDEX IF NOT EXISTS idx_statements_occurrence ON statements(occurrence_id);
CREATE INDEX IF NOT EXISTS idx_statements_holder ON statements(holder_id);
CREATE INDEX IF NOT EXISTS idx_statements_object ON statements(object_id);
CREATE INDEX IF NOT EXISTS idx_statements_live_fragment ON statements(fragment_id) WHERE retracted_at IS NULL AND rank <> 'deprecated';

CREATE TABLE IF NOT EXISTS statement_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES statements(id),
  to_id INTEGER NOT NULL REFERENCES statements(id),
  kind TEXT NOT NULL CHECK (kind IN ('corrects','retells','contradicts')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  note TEXT,
  UNIQUE (from_id, to_id, kind),
  CHECK (from_id != to_id)
);
CREATE INDEX IF NOT EXISTS idx_statement_links_to ON statement_links(to_id);

CREATE TABLE IF NOT EXISTS statement_rank_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  statement_id INTEGER NOT NULL REFERENCES statements(id),
  old_rank TEXT NOT NULL,
  new_rank TEXT NOT NULL CHECK (new_rank IN ('preferred','normal','deprecated')),
  basis_statement_id INTEGER REFERENCES statements(id),
  basis_clarification_id INTEGER REFERENCES clarification_requests(id),
  effective_at TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  reason TEXT NOT NULL,
  CHECK (basis_statement_id IS NOT NULL OR basis_clarification_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_statement_rank_changes_statement ON statement_rank_changes(statement_id, effective_at);

CREATE TABLE IF NOT EXISTS entity_names (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_id INTEGER NOT NULL REFERENCES entities(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('name','address_term','asr_variant')),
  perspective_id INTEGER REFERENCES entities(id),
  statement_id INTEGER REFERENCES statements(id),
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entity_names_unique
  ON entity_names(entity_id, name, kind, COALESCE(perspective_id, 0));
CREATE INDEX IF NOT EXISTS idx_entity_names_name ON entity_names(name);

CREATE TABLE IF NOT EXISTS entity_identity_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_a INTEGER NOT NULL REFERENCES entities(id),
  entity_b INTEGER NOT NULL REFERENCES entities(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','same','different')),
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_by TEXT,
  resolved_at TEXT,
  resolution_note TEXT,
  UNIQUE (entity_a, entity_b),
  CHECK (entity_a < entity_b)
);

CREATE TABLE IF NOT EXISTS view_sources (
  view_kind TEXT NOT NULL,
  view_key TEXT NOT NULL,
  statement_id INTEGER NOT NULL REFERENCES statements(id),
  statement_fingerprint TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (view_kind, view_key, statement_id)
);
CREATE INDEX IF NOT EXISTS idx_view_sources_statement ON view_sources(statement_id);

CREATE TABLE IF NOT EXISTS legacy_event_map (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('occurrence','entity','day','none')),
  target_id INTEGER REFERENCES entities(id),
  target_date TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  title TEXT,
  event_date TEXT,
  CHECK (CASE target_type
           WHEN 'day' THEN target_date IS NOT NULL AND target_id IS NULL
           WHEN 'none' THEN target_id IS NULL AND target_date IS NULL AND note IS NOT NULL
           ELSE target_id IS NOT NULL AND target_date IS NULL END)
);
CREATE INDEX IF NOT EXISTS idx_legacy_event_map_event ON legacy_event_map(event_id);

CREATE TABLE IF NOT EXISTS occurrence_parents (
  occurrence_id INTEGER PRIMARY KEY REFERENCES entities(id),
  parent_id INTEGER NOT NULL REFERENCES entities(id),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (occurrence_id != parent_id)
);
CREATE INDEX IF NOT EXISTS idx_occurrence_parents_parent ON occurrence_parents(parent_id);
`;

function logUnloggedCorrections(db: Database): number {
  return db
    .prepare(
      `INSERT INTO statement_rank_changes
         (statement_id, old_rank, new_rank, basis_statement_id, effective_at, changed_by, changed_at, reason)
       SELECT l.to_id, 'deprecated', 'deprecated', l.from_id, f.said_at, ?, ?, 'corrected by statement ' || l.from_id
       FROM statement_links l JOIN statements f ON f.id = l.from_id
       WHERE l.kind = 'corrects' AND f.retracted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM statement_rank_changes c
                         WHERE c.statement_id = l.to_id AND c.basis_statement_id = l.from_id)`,
    )
    .run(HOST_ACTOR, nowIso()).changes;
}

export function applyStatementSchema(
  db: Database,
  addColumnIfMissing: (table: string, col: string, decl: string) => boolean,
): string[] {
  const applied: string[] = [];
  db.exec(STATEMENT_TABLES_SQL);
  if (addColumnIfMissing('statements', 'ended', 'INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0,1))'))
    applied.push('statements.ended');
  applyEntitySummarySchema(db);
  applyDraftSchema(db);
  applyGraphViews(db);
  for (const column of ['title', 'event_date'])
    if (addColumnIfMissing('legacy_event_map', column, 'TEXT')) applied.push(`legacy_event_map.${column}`);
  if (addColumnIfMissing('fragments', 'statement_status', 'TEXT')) applied.push('fragments.statement_status');
  if (addColumnIfMissing('fragments', 'statement_note', 'TEXT')) applied.push('fragments.statement_note');
  for (const table of ['pending_topics', 'clarification_requests', 'source_documents']) {
    if (addColumnIfMissing(table, 'related_targets', "TEXT NOT NULL DEFAULT '[]'"))
      applied.push(`${table}.related_targets`);
  }
  if (addColumnIfMissing('clarification_requests', 'preferred_statement_id', 'INTEGER'))
    applied.push('clarification_requests.preferred_statement_id');
  const upsert = db.prepare(
    `INSERT INTO attributes (key, label, value_type, single_valued, description)
     VALUES ($key, $label, $valueType, $singleValued, $description)
     ON CONFLICT(key) DO UPDATE SET label = excluded.label, value_type = excluded.value_type,
       single_valued = excluded.single_valued, description = excluded.description`,
  );
  for (const a of STATEMENT_ATTRIBUTES) {
    upsert.run({ ...a, singleValued: a.singleValued ? 1 : 0 });
  }
  const keys = JSON.stringify(STATEMENT_ATTRIBUTES.map((a) => a.key));
  const dropped = db
    .prepare(
      `DELETE FROM attributes WHERE key NOT IN (SELECT value FROM json_each(?))
         AND key NOT IN (SELECT DISTINCT attribute FROM statements WHERE attribute IS NOT NULL)`,
    )
    .run(keys).changes;
  if (dropped > 0) applied.push(`attributes: ${dropped} dropped`);
  const logged = logUnloggedCorrections(db);
  if (logged > 0)
    applied.push(`statement_rank_changes: ${logged} correction(s) of already-deprecated statements logged`);
  const pruned = pruneStaleContradictions(db);
  if (pruned > 0) applied.push(`statement_links: ${pruned} contradiction(s) the current rule no longer finds removed`);
  const fingerprints = applyStatementFingerprintSchema(db);
  if (fingerprints > 0) applied.push(`statement_fingerprints: ${fingerprints} filled`);
  const rowFingerprints = applyRowFingerprintSchema(db);
  if (rowFingerprints > 0) applied.push(`row_fingerprints: ${rowFingerprints} filled`);
  return applied;
}

const DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;
const MONTH_DAY_RE = /^--(\d{2})-(\d{2})$/;

function dateParts(value: string): [string | null, string | null, string | null] | null {
  const md = MONTH_DAY_RE.exec(value);
  if (md) return [null, md[1]!, md[2]!];
  const m = DATE_RE.exec(value);
  return m ? [m[1]!, m[2] ?? null, m[3] ?? null] : null;
}

function checkPartialDate(value: string, allowMonthDay = false): string | null {
  const parts = dateParts(value);
  if (!parts || (parts[0] === null && !allowMonthDay)) {
    return allowMonthDay
      ? 'must be YYYY, YYYY-MM or YYYY-MM-DD, or --MM-DD when only the month and day are known'
      : 'must be YYYY, YYYY-MM or YYYY-MM-DD';
  }
  const [year, mm, dd] = parts;
  if (mm !== null) {
    const month = Number(mm);
    if (month < 1 || month > 12) return 'has an invalid month';
    if (dd !== null) {
      const day = Number(dd);
      const last = new Date(Date.UTC(year === null ? 2000 : Number(year), month, 0)).getUTCDate();
      if (day < 1 || day > last) return 'has an invalid day';
    }
  }
  return null;
}

export function lowerBound(value: string): string {
  const [y, m, d] = value.split('-');
  return `${y}-${m ?? '01'}-${d ?? '01'}`;
}

export function upperBound(value: string): string {
  const [y, m, d] = value.split('-');
  if (d) return value;
  if (m) {
    const last = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
    return `${y}-${m}-${String(last).padStart(2, '0')}`;
  }
  return `${y}-12-31`;
}

export function intervalsOverlap(
  a: { valid_from: string | null; valid_to: string | null },
  b: { valid_from: string | null; valid_to: string | null },
): boolean {
  const aStart = a.valid_from ? lowerBound(a.valid_from) : '0000-01-01';
  const aEnd = a.valid_to
    ? upperBound(a.valid_to)
    : a.valid_from && !a.valid_to
      ? upperBound(a.valid_from)
      : '9999-12-31';
  const bStart = b.valid_from ? lowerBound(b.valid_from) : '0000-01-01';
  const bEnd = b.valid_to
    ? upperBound(b.valid_to)
    : b.valid_from && !b.valid_to
      ? upperBound(b.valid_from)
      : '9999-12-31';
  return aStart <= bEnd && bStart <= aEnd;
}

function dayBefore(day: string): string {
  const d = new Date(`${day.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

interface StatementSpan {
  valid_from: string | null;
  valid_to: string | null;
  ended: number | null;
  said_at: string;
}

function lastHeldDay(s: StatementSpan): string {
  let end = s.valid_to
    ? upperBound(s.valid_to) === s.valid_to
      ? s.valid_to
      : dayBefore(lowerBound(s.valid_to))
    : s.valid_from
      ? upperBound(s.valid_from)
      : '9999-12-31';
  if (s.ended === 1 && s.said_at) {
    const before = dayBefore(s.said_at);
    if (before < end) end = before;
  }
  return end;
}

function heldTogether(a: StatementSpan, b: StatementSpan): boolean {
  const aStart = a.valid_from ? lowerBound(a.valid_from) : '0000-01-01';
  const bStart = b.valid_from ? lowerBound(b.valid_from) : '0000-01-01';
  return aStart <= lastHeldDay(b) && bStart <= lastHeldDay(a);
}

export interface StatementEnd {
  valid_to: string | null;
  ended?: number | null;
  said_at?: string | null;
}

export function endedBy(s: StatementEnd, day: string): boolean {
  if (s.ended === 1 && !!s.said_at && s.said_at <= day) return true;
  return !!s.valid_to && upperBound(s.valid_to) < day;
}

interface ValueComparison {
  normalise(value: string): string | null;
  differ?(a: string, b: string): boolean;
}

const CN_DIGITS: Readonly<Record<string, number>> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function smallNumber(text: string): number | null {
  if (/^\d{1,2}$/.test(text)) return Number(text) || null;
  const m = /^([一二两三四五六七八九])?(十)?([一二三四五六七八九])?$/.exec(text);
  if (!m || text === '') return null;
  const tens = m[1] ? CN_DIGITS[m[1]]! : 1;
  const ones = m[3] ? CN_DIGITS[m[3]]! : 0;
  if (!m[2]) return m[3] ? null : tens;
  return tens * 10 + ones;
}

const BIRTH_ORDER_RE = /^(?:[一-鿿]{1,6}?[中里])?(排行|排|行)?(第|老)?(.+?)(?:个|位)?$/;

function birthOrderPosition(value: string): string | null {
  const m = BIRTH_ORDER_RE.exec(value.normalize('NFKC').replace(/\s+/g, ''));
  if (!m || (!m[1] && !m[2])) return null;
  const n = m[2] === '老' && m[3] === '大' ? 1 : smallNumber(m[3]!);
  return n === null ? null : String(n);
}

const DATE_COMPARISON: ValueComparison = {
  normalise: (value) => (dateParts(value) ? value : null),
  differ: (a, b) => {
    const x = dateParts(a)!;
    const y = dateParts(b)!;
    return x.some((part, i) => part !== null && y[i] !== null && part !== y[i]);
  },
};

const VALUE_COMPARISONS: ReadonlyMap<string, ValueComparison> = new Map<string, ValueComparison>([
  ['birth_order', { normalise: birthOrderPosition }],
  ...STATEMENT_ATTRIBUTES.filter((a) => a.valueType === 'date').map((a) => [a.key, DATE_COMPARISON] as const),
]);

type ComparedValue = { object_id: number | null; value: string | null };

export function statementValuesDiffer(attribute: string | null, a: ComparedValue, b: ComparedValue): boolean {
  if (a.object_id !== null) return a.object_id !== b.object_id;
  const comparison = attribute ? VALUE_COMPARISONS.get(attribute) : undefined;
  if (!comparison) return (a.value ?? '') !== (b.value ?? '');
  const x = comparison.normalise(a.value ?? '');
  const y = comparison.normalise(b.value ?? '');
  if (x === null || y === null) return false;
  return comparison.differ ? comparison.differ(x, y) : x !== y;
}

export function statementValueKey(attribute: string | null, s: ComparedValue): string {
  if (s.object_id !== null) return `#${s.object_id}`;
  const text = s.value ?? '';
  const normalised = attribute ? VALUE_COMPARISONS.get(attribute)?.normalise(text) : null;
  return normalised != null ? `=${normalised}` : text;
}

export function statementFingerprint(s: {
  fragment_id: number;
  span_start: number;
  span_end: number;
  subject_id: number;
  kind: string;
  attribute: string | null;
  object_id: number | null;
  value: string | null;
  content: string;
  valid_from: string | null;
  valid_to: string | null;
  holder_id: number | null;
  hedged: number;
}): string {
  const parts = [
    s.fragment_id,
    s.span_start,
    s.span_end,
    s.subject_id,
    s.kind,
    s.attribute ?? '',
    s.object_id ?? '',
    s.value ?? '',
    s.content,
    s.valid_from ?? '',
    s.valid_to ?? '',
    s.holder_id,
    s.hedged,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

interface EntityRow {
  id: number;
  type: string;
  merged_into: number | null;
}

function lookupEntity(db: Database, id: number): EntityRow | undefined {
  return db.prepare('SELECT id, type, merged_into FROM entities WHERE id = ?').get(id) as EntityRow | undefined;
}

function optionalText(v: unknown, field: string, errors: string[]): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') {
    errors.push(`${field} must be a string`);
    return null;
  }
  const t = v.trim();
  return t === '' ? null : t;
}

function optionalId(v: unknown, field: string, errors: string[]): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
    errors.push(`${field} must be a positive integer`);
    return null;
  }
  return n;
}

const STATEMENT_INPUT_KEYS = new Set([
  'fragment_id',
  'excerpt',
  'span_start',
  'subject_id',
  'subject_as',
  'kind',
  'attribute',
  'object_id',
  'object_as',
  'value',
  'content',
  'occurrence_id',
  'valid_from',
  'valid_to',
  'ended',
  'time_text',
  'holder_id',
  'hedged',
  'corrects',
  'retells',
]);

interface PreparedStatement {
  fragment_id: number;
  span_start: number;
  span_end: number;
  excerpt: string;
  subject_id: number;
  subject_as: string | null;
  kind: StatementKind;
  attribute: string | null;
  object_id: number | null;
  object_as: string | null;
  value: string | null;
  content: string;
  occurrence_id: number | null;
  valid_from: string | null;
  valid_to: string | null;
  ended: number;
  time_text: string | null;
  holder_id: number | null;
  hedged: number;
  said_at: string;
  links: Array<{ kind: 'corrects' | 'retells'; toId: number | null; batchIndex: number | null }>;
}

function requireEntity(
  db: Database,
  id: number | null,
  field: string,
  errors: string[],
  allowedTypes?: readonly string[],
): void {
  if (id === null) return;
  const row = lookupEntity(db, id);
  if (!row) {
    errors.push(`${field}: entity ${id} not found`);
    return;
  }
  if (row.merged_into !== null) {
    errors.push(`${field}: entity ${id} was merged into ${row.merged_into}; use ${row.merged_into}`);
    return;
  }
  if (allowedTypes && !allowedTypes.includes(row.type)) {
    errors.push(`${field}: entity ${id} is a ${row.type}; expected ${allowedTypes.join(' or ')}`);
  }
}

function prepareStatement(
  db: Database,
  raw: unknown,
  index: number,
  saidAtFor: SaidAtOverride | undefined,
): { ok: PreparedStatement } | { errors: string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { errors: ['must be a JSON object'] };
  const item = raw as Record<string, unknown>;
  for (const key of Object.keys(item)) {
    if (!STATEMENT_INPUT_KEYS.has(key)) errors.push(`unknown field "${key}"`);
  }

  const fragmentId = optionalId(item.fragment_id, 'fragment_id', errors);
  if (fragmentId === null && !errors.some((e) => e.startsWith('fragment_id'))) errors.push('fragment_id is required');
  const excerpt = typeof item.excerpt === 'string' ? item.excerpt : '';
  if (!excerpt.trim()) errors.push('excerpt is required: copy the words from the fragment exactly');
  else if (excerpt.length > MAX_EXCERPT_CHARS)
    errors.push(
      `excerpt is longer than ${MAX_EXCERPT_CHARS} characters; quote only the words that support this statement`,
    );

  let spanStart = -1;
  let saidAt = '';
  if (fragmentId !== null) {
    const frag = db.prepare('SELECT raw_text, conversation_date FROM fragments WHERE id = ?').get(fragmentId) as
      { raw_text: string; conversation_date: string | null } | undefined;
    if (!frag) {
      errors.push(`fragment_id: fragment ${fragmentId} not found`);
    } else {
      saidAt = saidAtFor?.(fragmentId) ?? (frag.conversation_date?.trim() || '');
      if (!saidAt) errors.push(`fragment ${fragmentId} has no conversation_date to take said_at from`);
      if (excerpt.trim()) {
        let givenStart: number | null = null;
        if (item.span_start !== undefined && item.span_start !== null && item.span_start !== '') {
          const n = typeof item.span_start === 'string' ? Number(item.span_start) : item.span_start;
          if (typeof n === 'number' && Number.isInteger(n) && n >= 0) givenStart = n;
          else errors.push('span_start must be a non-negative integer');
        }
        if (givenStart !== null) {
          if (frag.raw_text.slice(givenStart, givenStart + excerpt.length) !== excerpt) {
            errors.push(`excerpt does not appear in fragment ${fragmentId} at span_start ${givenStart}`);
          } else {
            spanStart = givenStart;
          }
        } else {
          const first = frag.raw_text.indexOf(excerpt);
          if (first < 0) {
            errors.push(`excerpt is not a verbatim part of fragment ${fragmentId}; copy it character for character`);
          } else if (frag.raw_text.indexOf(excerpt, first + 1) >= 0) {
            errors.push(
              `excerpt occurs more than once in fragment ${fragmentId}; pass span_start or quote a longer span`,
            );
          } else {
            spanStart = first;
          }
        }
        if (spanStart >= 0) {
          const draftError = draftStatementSpanError(db, fragmentId, spanStart, excerpt.length, item.corrects);
          if (draftError) errors.push(draftError);
        }
      }
    }
  }

  const subjectId = optionalId(item.subject_id, 'subject_id', errors);
  if (subjectId === null && !errors.some((e) => e.startsWith('subject_id'))) errors.push('subject_id is required');
  requireEntity(db, subjectId, 'subject_id', errors);

  const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
  if (!(STATEMENT_KINDS as readonly string[]).includes(kind)) {
    errors.push(`kind must be one of ${STATEMENT_KINDS.join(', ')}`);
  }

  const attribute = optionalText(item.attribute, 'attribute', errors);
  const spec = attribute ? ATTRIBUTE_BY_KEY.get(attribute) : undefined;
  if (attribute && !spec) {
    errors.push(
      `attribute "${attribute}" is not in the list (${STATEMENT_ATTRIBUTES.map((a) => a.key).join(', ')}); leave it empty for anything else`,
    );
  }

  const objectId = optionalId(item.object_id, 'object_id', errors);
  requireEntity(db, objectId, 'object_id', errors, spec?.objectTypes);
  let value = optionalText(item.value, 'value', errors);
  if (spec) {
    if (spec.valueType === 'entity' && objectId === null) errors.push(`attribute ${spec.key} needs object_id`);
    if (spec.valueType !== 'entity' && value === null) errors.push(`attribute ${spec.key} needs value`);
    if (spec.valueType === 'date' && value !== null) {
      const bad = checkPartialDate(value, spec.monthDay);
      if (bad) errors.push(`value for ${spec.key} ${bad}`);
    }
    if (spec.valueType === 'entity') value = null;
  }

  const content = typeof item.content === 'string' ? item.content.trim() : '';
  if (!content) errors.push('content is required: one sentence that reads on its own');

  const occurrenceId = optionalId(item.occurrence_id, 'occurrence_id', errors);
  requireEntity(db, occurrenceId, 'occurrence_id', errors, ['occurrence']);

  const validFrom = optionalText(item.valid_from, 'valid_from', errors);
  const validTo = optionalText(item.valid_to, 'valid_to', errors);
  for (const [name, v] of [
    ['valid_from', validFrom],
    ['valid_to', validTo],
  ] as const) {
    if (v !== null) {
      const bad = checkPartialDate(v);
      if (bad) errors.push(`${name} ${bad}; keep the original wording in time_text`);
    }
  }
  if (
    validFrom &&
    validTo &&
    !checkPartialDate(validFrom) &&
    !checkPartialDate(validTo) &&
    lowerBound(validFrom) > upperBound(validTo)
  ) {
    errors.push('valid_from is after valid_to');
  }
  let ended = 0;
  if (item.ended !== undefined && item.ended !== null) {
    if (item.ended === true || item.ended === 1 || item.ended === '1' || item.ended === 'true') ended = 1;
    else if (!(item.ended === false || item.ended === 0 || item.ended === '0' || item.ended === 'false'))
      errors.push('ended must be true or false');
  }
  if (ended === 1 && validTo && saidAt && !checkPartialDate(validTo) && lowerBound(validTo) > saidAt) {
    errors.push(`ended is true but valid_to ${validTo} is after the day this was said (${saidAt})`);
  }

  const holderUnknown = item.holder_id === UNKNOWN_HOLDER;
  const holderId = holderUnknown ? null : optionalId(item.holder_id, 'holder_id', errors);
  if (!holderUnknown && holderId === null && !errors.some((e) => e.startsWith('holder_id')))
    errors.push(
      `holder_id is required: whose claim or view this is, or "${UNKNOWN_HOLDER}" when the user relays it without saying who`,
    );
  requireEntity(db, holderId, 'holder_id', errors, ['person', 'group', 'organization']);

  let hedged = 0;
  if (item.hedged !== undefined && item.hedged !== null) {
    if (item.hedged === true || item.hedged === 1 || item.hedged === '1' || item.hedged === 'true') hedged = 1;
    else if (item.hedged === false || item.hedged === 0 || item.hedged === '0' || item.hedged === 'false') hedged = 0;
    else errors.push('hedged must be true or false');
  }

  const links: PreparedStatement['links'] = [];
  const hasCorrects = item.corrects !== undefined && item.corrects !== null && item.corrects !== '';
  const hasRetells = item.retells !== undefined && item.retells !== null && item.retells !== '';
  if (hasCorrects && hasRetells) {
    errors.push('a statement either corrects or retells an earlier one, not both');
  } else if (hasCorrects || hasRetells) {
    const field = hasCorrects ? 'corrects' : 'retells';
    const raw = hasCorrects ? item.corrects : item.retells;
    const refs = Array.isArray(raw) ? raw : [raw];
    if (field === 'retells' && refs.length > 1) errors.push('retells names one earlier statement');
    if (refs.length === 0) errors.push(`${field} is empty`);
    for (const ref of refs) {
      const inBatch = typeof ref === 'string' ? /^#(\d+)$/.exec(ref.trim()) : null;
      if (inBatch) {
        const n = Number(inBatch[1]);
        if (n >= index) errors.push(`${field}: "#${n}" must name an earlier item of this batch`);
        else if (links.some((l) => l.batchIndex === n)) errors.push(`${field}: "#${n}" is listed twice`);
        else links.push({ kind: field, toId: null, batchIndex: n });
        continue;
      }
      const toId = optionalId(ref, field, errors);
      if (toId === null) continue;
      const target = db.prepare('SELECT said_at, retracted_at FROM statements WHERE id = ?').get(toId) as
        { said_at: string; retracted_at: string | null } | undefined;
      if (!target) errors.push(`${field}: statement ${toId} not found`);
      else if (target.retracted_at) errors.push(`${field}: statement ${toId} was retracted`);
      else if (saidAt && target.said_at > saidAt)
        errors.push(`${field}: statement ${toId} was said after this fragment`);
      else if (links.some((l) => l.toId === toId)) errors.push(`${field}: statement ${toId} is listed twice`);
      else links.push({ kind: field, toId, batchIndex: null });
    }
  }

  if (errors.length > 0) return { errors };
  return {
    ok: {
      fragment_id: fragmentId as number,
      span_start: spanStart,
      span_end: spanStart + excerpt.length,
      excerpt,
      subject_id: subjectId as number,
      subject_as: optionalText(item.subject_as, 'subject_as', []),
      kind: kind as StatementKind,
      attribute,
      object_id: objectId,
      object_as: optionalText(item.object_as, 'object_as', []),
      value,
      content,
      occurrence_id: occurrenceId,
      valid_from: validFrom,
      valid_to: validTo,
      ended,
      time_text: optionalText(item.time_text, 'time_text', []),
      holder_id: holderId,
      hedged,
      said_at: saidAt,
      links,
    },
  };
}

function syncRank(db: Database, statementId: number, actor: string, reason: string): boolean {
  const row = db
    .prepare(`SELECT s.rank AS current, ${rankAsOfSql('s', "'9999-12-31'")} AS rank FROM statements s WHERE s.id = ?`)
    .get(statementId) as { current: StatementRank; rank: StatementRank } | undefined;
  if (!row || row.current === row.rank) return false;
  db.prepare('UPDATE statements SET rank = ? WHERE id = ?').run(row.rank, statementId);
  writeAudit(db, actor, {
    action: 'UPDATE',
    tableName: 'statements',
    rowId: String(statementId),
    reason: `rank ${row.current} → ${row.rank}: ${reason}`,
    oldValues: JSON.stringify({ rank: row.current }),
    newValues: JSON.stringify({ rank: row.rank }),
  });
  return true;
}

function recordRankChange(
  db: Database,
  input: {
    statementId: number;
    newRank: StatementRank;
    basisStatementId: number | null;
    basisClarificationId: number | null;
    effectiveAt: string;
    actor: string;
    reason: string;
  },
): boolean {
  const current = db.prepare('SELECT rank FROM statements WHERE id = ?').get(input.statementId) as
    { rank: StatementRank } | undefined;
  if (!current) return false;
  db.prepare(
    `INSERT INTO statement_rank_changes
       (statement_id, old_rank, new_rank, basis_statement_id, basis_clarification_id, effective_at, changed_by, changed_at, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.statementId,
    current.rank,
    input.newRank,
    input.basisStatementId,
    input.basisClarificationId,
    input.effectiveAt,
    input.actor,
    nowIso(),
    input.reason,
  );
  return syncRank(db, input.statementId, input.actor, input.reason);
}

const hasTime = (x: { valid_from: string | null; valid_to: string | null }): boolean =>
  x.valid_from !== null || x.valid_to !== null;

function linkContradictions(db: Database, id: number, s: PreparedStatement, ts: string): number {
  const spec = s.attribute ? ATTRIBUTE_BY_KEY.get(s.attribute) : undefined;
  if (!spec?.singleValued) return 0;
  const others = db
    .prepare(
      `SELECT id, object_id, value, valid_from, valid_to, ended, said_at FROM statements
       WHERE subject_id = ? AND attribute = ? AND id < ? AND retracted_at IS NULL AND rank != 'deprecated'`,
    )
    .all(s.subject_id, s.attribute, id) as Array<{
    id: number;
    object_id: number | null;
    value: string | null;
    valid_from: string | null;
    valid_to: string | null;
    ended: number | null;
    said_at: string;
  }>;
  let count = 0;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO statement_links (from_id, to_id, kind, created_by, created_at, note)
     VALUES (?, ?, 'contradicts', ?, ?, ?)`,
  );
  for (const o of others) {
    if (!statementValuesDiffer(s.attribute, s, o)) continue;
    if (spec.changesOverTime && (!hasTime(s) || !hasTime(o))) continue;
    if (!heldTogether(s, o)) continue;
    const info = insert.run(id, o.id, HOST_ACTOR, ts, `${s.attribute} differs while both hold`);
    count += info.changes;
  }
  return count;
}

function pruneStaleContradictions(db: Database): number {
  const rows = db
    .prepare(
      `SELECT l.id, a.attribute, a.object_id AS a_object, a.value AS a_value, a.valid_from AS a_from, a.valid_to AS a_to,
              a.ended AS a_ended, a.said_at AS a_said,
              b.object_id AS b_object, b.value AS b_value, b.valid_from AS b_from, b.valid_to AS b_to,
              b.ended AS b_ended, b.said_at AS b_said,
              a.subject_id = b.subject_id AND a.attribute = b.attribute AS same
         FROM statement_links l
         JOIN statements a ON a.id = l.from_id
         JOIN statements b ON b.id = l.to_id
        WHERE l.kind = 'contradicts' AND l.created_by = ?`,
    )
    .all(HOST_ACTOR) as Array<{
    id: number;
    attribute: string | null;
    a_object: number | null;
    a_value: string | null;
    a_from: string | null;
    a_to: string | null;
    a_ended: number | null;
    a_said: string;
    b_object: number | null;
    b_value: string | null;
    b_from: string | null;
    b_to: string | null;
    b_ended: number | null;
    b_said: string;
    same: number;
  }>;
  let removed = 0;
  for (const r of rows) {
    const spec = r.attribute ? ATTRIBUTE_BY_KEY.get(r.attribute) : undefined;
    const a = { valid_from: r.a_from, valid_to: r.a_to, ended: r.a_ended, said_at: r.a_said };
    const b = { valid_from: r.b_from, valid_to: r.b_to, ended: r.b_ended, said_at: r.b_said };
    const holds =
      r.same === 1 &&
      !!spec?.singleValued &&
      statementValuesDiffer(
        r.attribute,
        { object_id: r.a_object, value: r.a_value },
        { object_id: r.b_object, value: r.b_value },
      ) &&
      !(spec.changesOverTime && (!hasTime(a) || !hasTime(b))) &&
      heldTogether(a, b);
    if (holds) continue;
    const old = snapshotById(db, 'statement_links', r.id);
    db.prepare('DELETE FROM statement_links WHERE id = ?').run(r.id);
    writeAudit(db, HOST_ACTOR, {
      action: 'DELETE',
      tableName: 'statement_links',
      rowId: String(r.id),
      reason: 'contradiction no longer found by the current rule',
      oldValues: old,
      newValues: null,
    });
    removed++;
  }
  return removed;
}

export interface AddStatementsResult {
  ids: number[];
  contradictions: number;
  message: string;
}

export type SaidAtOverride = (fragmentId: number) => string | undefined;

export function addStatements(
  items: unknown,
  rationale: string | null,
  actor: string,
  saidAtFor?: SaidAtOverride,
  sessionId?: string | null,
): AddStatementsResult {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ChronicleInvalidInputError('statements must be a non-empty JSON array');
  }
  if (items.length > MAX_BATCH) {
    throw new ChronicleInvalidInputError(`at most ${MAX_BATCH} statements per call; split the batch`);
  }
  const db = getWritableDb();
  const txn = db.transaction((): AddStatementsResult => {
    const prepared: PreparedStatement[] = [];
    const problems: string[] = [];
    items.forEach((raw, i) => {
      const r = prepareStatement(db, raw, i, saidAtFor);
      if ('errors' in r) problems.push(`statements[${i}]: ${r.errors.join('; ')}`);
      else prepared.push(r.ok);
    });
    if (problems.length === 0)
      prepared.forEach((s, i) => {
        for (const l of s.links) {
          const n = l.batchIndex;
          if (n !== null && prepared[n] && (prepared[n] as PreparedStatement).said_at > s.said_at) {
            problems.push(`statements[${i}]: ${l.kind} "#${n}" was said after this statement`);
          }
        }
      });
    if (problems.length > 0) {
      throw new ChronicleInvalidInputError(
        `nothing written; ${problems.length} of ${items.length} statements are invalid:\n${problems.join('\n')}`,
      );
    }

    const writtenFragments = [...new Set(prepared.map((s) => s.fragment_id))];
    assertNoForeignClaim(db, writtenFragments, sessionId);

    const ts = nowIso();
    const insert = db.prepare(
      `INSERT INTO statements (fragment_id, span_start, span_end, excerpt, subject_id, subject_as, kind, attribute,
         object_id, object_as, value, content, occurrence_id, valid_from, valid_to, ended, time_text, holder_id, hedged,
         said_at, created_at, created_by)
       VALUES ($fragment_id, $span_start, $span_end, $excerpt, $subject_id, $subject_as, $kind, $attribute,
         $object_id, $object_as, $value, $content, $occurrence_id, $valid_from, $valid_to, $ended, $time_text, $holder_id, $hedged,
         $said_at, $ts, $actor)`,
    );
    const ids: number[] = [];
    let contradictions = 0;
    const reason = auditReason('add-statements', rationale);
    for (const s of prepared) {
      const { links, ...row } = s;
      const id = Number(insert.run({ ...row, ts, actor }).lastInsertRowid);
      ids.push(id);
      writeAudit(db, actor, {
        action: 'INSERT',
        tableName: 'statements',
        rowId: String(id),
        reason,
        oldValues: null,
        newValues: snapshotById(db, 'statements', id),
      });
      for (const link of links) {
        const toId = link.toId ?? (ids[link.batchIndex as number] as number);
        db.prepare(
          `INSERT INTO statement_links (from_id, to_id, kind, created_by, created_at) VALUES (?, ?, ?, ?, ?)`,
        ).run(id, toId, link.kind, actor, ts);
        if (link.kind === 'corrects') {
          recordRankChange(db, {
            statementId: toId,
            newRank: 'deprecated',
            basisStatementId: id,
            basisClarificationId: null,
            effectiveAt: s.said_at,
            actor: HOST_ACTOR,
            reason: `corrected by statement ${id}`,
          });
        }
      }
      const nameKind = NAME_KIND_BY_ATTRIBUTE[s.attribute ?? ''];
      if (nameKind) {
        db.prepare(
          `INSERT OR IGNORE INTO entity_names (entity_id, name, kind, perspective_id, statement_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          s.subject_id,
          s.value,
          nameKind,
          nameKind === 'address_term' ? (s.object_id ?? USER_ENTITY_ID) : null,
          id,
          ts,
        );
      }
      const flipped = db
        .prepare(
          `UPDATE fragments SET statement_status = 'extracted', statement_note = NULL
            WHERE id = ? AND statement_status IS NOT 'extracted'`,
        )
        .run(s.fragment_id);
      if (flipped.changes > 0)
        writeAudit(db, actor, {
          action: 'UPDATE',
          tableName: 'fragments',
          rowId: String(s.fragment_id),
          reason: `add-statements: statement #${id}`,
          oldValues: null,
          newValues: JSON.stringify({ statement_status: 'extracted' }),
        });
    }
    releaseFragmentClaims(db, writtenFragments, sessionId);
    prepared.forEach((s, i) => {
      contradictions += linkContradictions(db, ids[i] as number, s, ts);
    });
    const fragments = new Set(prepared.map((s) => s.fragment_id)).size;
    return {
      ids,
      contradictions,
      message:
        `Statements added: ${ids.length} from ${fragments} fragment(s), ids ${ids[0]}-${ids[ids.length - 1]}` +
        (contradictions > 0 ? `; ${contradictions} contradiction link(s) recorded` : ''),
    };
  });
  return txn();
}

export function carryStatementHistory(
  db: Database,
  replaced: ReadonlyMap<number, number>,
  dropping: ReadonlySet<number>,
  actor: string,
): void {
  const move = (table: 'statement_links' | 'statement_rank_changes', column: string, rowId: number, to: number) => {
    const old = snapshotById(db, table, rowId);
    if (!db.prepare(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE id = ?`).run(to, rowId).changes) return;
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: table,
      rowId: String(rowId),
      reason: `statement rewritten as ${to}`,
      oldValues: old,
      newValues: snapshotById(db, table, rowId),
    });
  };
  const touched = new Set<number>();
  for (const [oldId, newId] of replaced) {
    const links = db
      .prepare('SELECT id, from_id, to_id, kind, created_by FROM statement_links WHERE from_id = ? OR to_id = ?')
      .all(oldId, oldId) as Array<{ id: number; from_id: number; to_id: number; kind: string; created_by: string }>;
    for (const l of links) {
      const other = l.from_id === oldId ? l.to_id : l.from_id;
      if (dropping.has(other)) continue;
      if (l.kind === 'contradicts' && l.created_by === HOST_ACTOR) continue;
      move('statement_links', l.from_id === oldId ? 'from_id' : 'to_id', l.id, newId);
      touched.add(other);
    }
    const own = db
      .prepare('SELECT id, basis_statement_id FROM statement_rank_changes WHERE statement_id = ?')
      .all(oldId) as Array<{ id: number; basis_statement_id: number | null }>;
    for (const c of own)
      if (c.basis_statement_id === null || !dropping.has(c.basis_statement_id))
        move('statement_rank_changes', 'statement_id', c.id, newId);
    const given = db
      .prepare('SELECT id, statement_id FROM statement_rank_changes WHERE basis_statement_id = ?')
      .all(oldId) as Array<{ id: number; statement_id: number }>;
    for (const c of given) {
      if (dropping.has(c.statement_id)) continue;
      move('statement_rank_changes', 'basis_statement_id', c.id, newId);
      touched.add(c.statement_id);
    }
    touched.add(newId);
  }
  for (const id of touched) syncRank(db, replaced.get(id) ?? id, HOST_ACTOR, 'history moved to a rewritten statement');
}

function dropStatementNames(db: Database, statementId: number, actor: string, reason: string): void {
  const rows = db
    .prepare('SELECT id, entity_id, name, kind, perspective_id FROM entity_names WHERE statement_id = ?')
    .all(statementId) as Array<{
    id: number;
    entity_id: number;
    name: string;
    kind: string;
    perspective_id: number | null;
  }>;
  for (const n of rows) {
    const attributes = Object.keys(NAME_KIND_BY_ATTRIBUTE).filter((a) => NAME_KIND_BY_ATTRIBUTE[a] === n.kind);
    const other = db
      .prepare(
        `SELECT s.id FROM statements s
          WHERE s.subject_id = $entity AND s.value = $name AND s.retracted_at IS NULL AND s.id != $statement
            AND s.attribute IN (${attributes.map((_, i) => `$a${i}`).join(',')})
            AND ($kind != 'address_term'
                 OR COALESCE(s.object_id, ${USER_ENTITY_ID}) = COALESCE($perspective, ${USER_ENTITY_ID})
                 OR NOT EXISTS (SELECT 1 FROM entity_names e WHERE e.statement_id = s.id))
          ORDER BY ($kind = 'address_term'
                    AND COALESCE(s.object_id, ${USER_ENTITY_ID}) != COALESCE($perspective, ${USER_ENTITY_ID})), s.id
          LIMIT 1`,
      )
      .get({
        entity: n.entity_id,
        name: n.name,
        statement: statementId,
        kind: n.kind,
        perspective: n.perspective_id,
        ...Object.fromEntries(attributes.map((a, i) => [`a${i}`, a])),
      }) as { id: number } | undefined;
    const old = snapshotById(db, 'entity_names', n.id);
    if (other) db.prepare('UPDATE entity_names SET statement_id = ? WHERE id = ?').run(other.id, n.id);
    else db.prepare('DELETE FROM entity_names WHERE id = ?').run(n.id);
    writeAudit(db, actor, {
      action: other ? 'UPDATE' : 'DELETE',
      tableName: 'entity_names',
      rowId: String(n.id),
      reason,
      oldValues: old,
      newValues: other ? snapshotById(db, 'entity_names', n.id) : null,
    });
  }
}

function restoreStatementNames(db: Database, statementId: number, actor: string, reason: string): void {
  const retraction = db
    .prepare(
      `SELECT id FROM audit_log WHERE table_name = 'statements' AND row_id = ? AND reason LIKE 'retract-statement:%'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(String(statementId)) as { id: number } | undefined;
  if (!retraction) return;
  const deleted = db
    .prepare(
      `SELECT old_values FROM audit_log
        WHERE table_name = 'entity_names' AND action = 'DELETE' AND reason = ? AND id > ? ORDER BY id`,
    )
    .all(`retract-statement #${statementId}`, retraction.id) as Array<{ old_values: string }>;
  for (const d of deleted) {
    const r = JSON.parse(d.old_values) as {
      id: number;
      entity_id: number;
      name: string;
      kind: string;
      perspective_id: number | null;
      statement_id: number | null;
      created_at: string;
    };
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO entity_names (id, entity_id, name, kind, perspective_id, statement_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.entity_id, r.name, r.kind, r.perspective_id, statementId, r.created_at);
    if (info.changes > 0)
      writeAudit(db, actor, {
        action: 'INSERT',
        tableName: 'entity_names',
        rowId: String(r.id),
        reason,
        oldValues: null,
        newValues: snapshotById(db, 'entity_names', r.id),
      });
  }
}

export function retractStatement(id: number, reason: string, actor: string): { message: string } {
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT retracted_at FROM statements WHERE id = ?').get(id) as
      { retracted_at: string | null } | undefined;
    if (!row) throw new ChronicleInvalidInputError(`statement ${id} not found`);
    if (row.retracted_at) throw new ChronicleInvalidInputError(`statement ${id} is already retracted`);
    const old = snapshotById(db, 'statements', id);
    db.prepare('UPDATE statements SET retracted_at = ?, retracted_reason = ? WHERE id = ?').run(
      nowIso(),
      reason.trim(),
      id,
    );
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'statements',
      rowId: String(id),
      reason: `retract-statement: ${reason.trim()}`,
      oldValues: old,
      newValues: snapshotById(db, 'statements', id),
    });
    dropStatementNames(db, id, actor, `retract-statement #${id}`);
    const touched = db
      .prepare(
        `SELECT statement_id FROM statement_rank_changes WHERE basis_statement_id = $id
         UNION SELECT to_id FROM statement_links WHERE from_id = $id AND kind = 'corrects'`,
      )
      .all({ id }) as Array<{ statement_id: number }>;
    let restored = 0;
    for (const { statement_id } of touched) {
      if (syncRank(db, statement_id, HOST_ACTOR, `statement ${id} retracted`)) restored += 1;
    }
    return {
      message:
        `Statement ${id} retracted` + (restored > 0 ? `; ${restored} statement(s) it had re-ranked restored` : ''),
    };
  })();
}

export function restoreRetractedStatement(id: number, reason: string, actor: string): { message: string } {
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT retracted_at FROM statements WHERE id = ?').get(id) as
      { retracted_at: string | null } | undefined;
    if (!row) throw new ChronicleInvalidInputError(`statement ${id} not found`);
    if (!row.retracted_at) throw new ChronicleInvalidInputError(`statement ${id} is not retracted`);
    const old = snapshotById(db, 'statements', id);
    db.prepare('UPDATE statements SET retracted_at = NULL, retracted_reason = NULL WHERE id = ?').run(id);
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'statements',
      rowId: String(id),
      reason: `restore-statement: ${reason.trim()}`,
      oldValues: old,
      newValues: snapshotById(db, 'statements', id),
    });
    restoreStatementNames(db, id, actor, `restore-statement #${id}`);
    const touched = db
      .prepare(
        `SELECT statement_id FROM statement_rank_changes WHERE basis_statement_id = $id
         UNION SELECT to_id FROM statement_links WHERE from_id = $id AND kind = 'corrects'`,
      )
      .all({ id }) as Array<{ statement_id: number }>;
    let moved = 0;
    for (const { statement_id } of touched) {
      if (syncRank(db, statement_id, HOST_ACTOR, `statement ${id} restored`)) moved += 1;
    }
    return { message: `Statement ${id} restored` + (moved > 0 ? `; ${moved} statement(s) re-ranked` : '') };
  })();
}

export function setStatementRank(
  input: {
    id: number;
    rank: string;
    basisStatementId: number | null;
    basisClarificationId: number | null;
    reason: string;
  },
  actor: string,
): { message: string } {
  if (!(STATEMENT_RANKS as readonly string[]).includes(input.rank)) {
    throw new ChronicleInvalidInputError(`rank must be one of ${STATEMENT_RANKS.join(', ')}`);
  }
  if ((input.basisStatementId === null) === (input.basisClarificationId === null)) {
    throw new ChronicleInvalidInputError('give exactly one of basis_statement_id or basis_clarification_id');
  }
  if (!input.reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const target = db.prepare('SELECT retracted_at FROM statements WHERE id = ?').get(input.id) as
      { retracted_at: string | null } | undefined;
    if (!target) throw new ChronicleInvalidInputError(`statement ${input.id} not found`);
    if (target.retracted_at) throw new ChronicleInvalidInputError(`statement ${input.id} is retracted`);
    let effectiveAt: string;
    if (input.basisStatementId !== null) {
      const basis = db
        .prepare('SELECT holder_id, said_at, retracted_at FROM statements WHERE id = ?')
        .get(input.basisStatementId) as { holder_id: number; said_at: string; retracted_at: string | null } | undefined;
      if (!basis) throw new ChronicleInvalidInputError(`basis statement ${input.basisStatementId} not found`);
      if (basis.retracted_at)
        throw new ChronicleInvalidInputError(`basis statement ${input.basisStatementId} is retracted`);
      if (basis.holder_id !== USER_ENTITY_ID) {
        throw new ChronicleInvalidInputError('the basis statement must be the user’s own (holder 1)');
      }
      effectiveAt = basis.said_at;
    } else {
      const req = db
        .prepare('SELECT status, resolved_at FROM clarification_requests WHERE id = ?')
        .get(input.basisClarificationId) as { status: string; resolved_at: string | null } | undefined;
      if (!req) throw new ChronicleInvalidInputError(`clarification ${input.basisClarificationId} not found`);
      if (req.status !== 'resolved' || !req.resolved_at) {
        throw new ChronicleInvalidInputError(`clarification ${input.basisClarificationId} is not resolved`);
      }
      effectiveAt = req.resolved_at.slice(0, 10);
    }
    const changed = recordRankChange(db, {
      statementId: input.id,
      newRank: input.rank as StatementRank,
      basisStatementId: input.basisStatementId,
      basisClarificationId: input.basisClarificationId,
      effectiveAt,
      actor,
      reason: input.reason.trim(),
    });
    const { rank } = db.prepare('SELECT rank FROM statements WHERE id = ?').get(input.id) as { rank: string };
    const message =
      rank !== input.rank
        ? `Statement ${input.id} stays ${rank}: a later-dated change outranks this one`
        : changed
          ? `Statement ${input.id} ranked ${input.rank}`
          : `Statement ${input.id} already ${input.rank}`;
    return { message };
  })();
}

export function markFragmentNothingToRecord(
  fragmentId: number,
  reason: string,
  actor: string,
  sessionId?: string | null,
): { message: string } {
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const frag = db.prepare('SELECT id FROM fragments WHERE id = ?').get(fragmentId);
    if (!frag) throw new ChronicleInvalidInputError(`fragment ${fragmentId} not found`);
    assertNoForeignClaim(db, [fragmentId], sessionId);
    const live = db
      .prepare('SELECT COUNT(*) AS n FROM statements WHERE fragment_id = ? AND retracted_at IS NULL')
      .get(fragmentId) as { n: number };
    if (live.n > 0) {
      throw new ChronicleInvalidInputError(`fragment ${fragmentId} already has ${live.n} statement(s)`);
    }
    db.prepare(`UPDATE fragments SET statement_status = 'nothing_to_record', statement_note = ? WHERE id = ?`).run(
      reason.trim(),
      fragmentId,
    );
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'fragments',
      rowId: String(fragmentId),
      reason: `mark-fragment-nothing-to-record: ${reason.trim()}`,
      oldValues: null,
      newValues: JSON.stringify({ statement_status: 'nothing_to_record' }),
    });
    releaseFragmentClaims(db, [fragmentId], sessionId);
    return { message: `Fragment ${fragmentId} marked as having nothing to record` };
  })();
}

export function addIdentityLink(a: number, b: number, reason: string, actor: string): { id: number; message: string } {
  if (a === b) throw new ChronicleInvalidInputError('entity_a and entity_b must differ');
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const [low, high] = a < b ? [a, b] : [b, a];
  const db = getWritableDb();
  return db.transaction(() => {
    const errors: string[] = [];
    requireEntity(db, low, 'entity', errors);
    requireEntity(db, high, 'entity', errors);
    if (errors.length > 0) throw new ChronicleInvalidInputError(errors.join('; '));
    const existing = db
      .prepare('SELECT id, status FROM entity_identity_links WHERE entity_a = ? AND entity_b = ?')
      .get(low, high) as { id: number; status: string } | undefined;
    if (existing) {
      return { id: existing.id, message: `Identity link already exists (id=${existing.id}, ${existing.status})` };
    }
    const id = Number(
      db
        .prepare(
          `INSERT INTO entity_identity_links (entity_a, entity_b, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(low, high, reason.trim(), actor, nowIso()).lastInsertRowid,
    );
    writeAudit(db, actor, {
      action: 'INSERT',
      tableName: 'entity_identity_links',
      rowId: String(id),
      reason: `add-identity-link: ${reason.trim()}`,
      oldValues: null,
      newValues: snapshotById(db, 'entity_identity_links', id),
    });
    return { id, message: `Identity link added (id=${id}): entity ${low} may be entity ${high}` };
  })();
}

export function resolveIdentityLink(
  id: number,
  status: string,
  note: string | null,
  actor: string,
): { message: string } {
  if (status !== 'same' && status !== 'different') {
    throw new ChronicleInvalidInputError('status must be same or different');
  }
  const db = getWritableDb();
  return db.transaction(() => {
    const link = db.prepare('SELECT entity_a, entity_b, status FROM entity_identity_links WHERE id = ?').get(id) as
      { entity_a: number; entity_b: number; status: string } | undefined;
    if (!link) throw new ChronicleInvalidInputError(`identity link ${id} not found`);
    if (link.status !== 'pending')
      throw new ChronicleInvalidInputError(`identity link ${id} is already ${link.status}`);
    if (status === 'same') {
      const a = lookupEntity(db, link.entity_a);
      const b = lookupEntity(db, link.entity_b);
      if (a?.merged_into !== link.entity_b && b?.merged_into !== link.entity_a) {
        throw new ChronicleInvalidInputError(
          `merge entity ${link.entity_a} and ${link.entity_b} with merge-entity first; this only records the outcome`,
        );
      }
    }
    const old = snapshotById(db, 'entity_identity_links', id);
    db.prepare(
      `UPDATE entity_identity_links SET status = ?, resolved_by = ?, resolved_at = ?, resolution_note = ? WHERE id = ?`,
    ).run(status, actor, nowIso(), note, id);
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'entity_identity_links',
      rowId: String(id),
      reason: `resolve-identity-link: ${status}${note ? `: ${note}` : ''}`,
      oldValues: old,
      newValues: snapshotById(db, 'entity_identity_links', id),
    });
    return { message: `Identity link ${id} resolved as ${status}` };
  })();
}

export function reopenIdentityLink(id: number, reason: string, actor: string): { message: string } {
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const old = snapshotById(db, 'entity_identity_links', id);
    if (old === null) throw new ChronicleInvalidInputError(`identity link ${id} not found`);
    db.prepare(
      `UPDATE entity_identity_links SET status = 'pending', resolved_by = NULL, resolved_at = NULL, resolution_note = NULL
        WHERE id = ?`,
    ).run(id);
    writeAudit(db, actor, {
      action: 'UPDATE',
      tableName: 'entity_identity_links',
      rowId: String(id),
      reason: `reopen-identity-link: ${reason.trim()}`,
      oldValues: old,
      newValues: snapshotById(db, 'entity_identity_links', id),
    });
    return { message: `Identity link ${id} is pending again` };
  })();
}

export function removeIdentityLink(id: number, reason: string, actor: string): { message: string } {
  if (!reason.trim()) throw new ChronicleInvalidInputError('reason is required');
  const db = getWritableDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT status FROM entity_identity_links WHERE id = ?').get(id) as
      { status: string } | undefined;
    if (!row) throw new ChronicleInvalidInputError(`identity link ${id} not found`);
    if (row.status !== 'pending') throw new ChronicleInvalidInputError(`identity link ${id} is ${row.status}`);
    const old = snapshotById(db, 'entity_identity_links', id);
    db.prepare('DELETE FROM entity_identity_links WHERE id = ?').run(id);
    writeAudit(db, actor, {
      action: 'DELETE',
      tableName: 'entity_identity_links',
      rowId: String(id),
      reason: `remove-identity-link: ${reason.trim()}`,
      oldValues: old,
      newValues: null,
    });
    return { message: `Identity link ${id} removed` };
  })();
}

function parseJsonArg(raw: string | undefined, name: string): unknown {
  if (!raw) throw new ChronicleInvalidInputError(`${name} is required`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new ChronicleInvalidInputError(`${name} must be JSON`);
  }
}

function idArg(raw: string | undefined, name: string): number {
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n <= 0)
    throw new ChronicleInvalidInputError(`${name} must be a positive integer`);
  return n;
}

function optionalIdArg(raw: string | undefined, name: string): number | null {
  return raw ? idArg(raw, name) : null;
}

export const STATEMENT_OPS: Record<string, (argv: string[], actor: string) => { message: string }> = {
  'add-statements': (argv, actor) =>
    addStatements(parseJsonArg(argv[0], 'statements'), argv[1] || null, actor, undefined, argv[2] || null),
  'retract-statement': (argv, actor) => retractStatement(idArg(argv[0], 'id'), argv[1] ?? '', actor),
  'restore-statement': (argv, actor) => restoreRetractedStatement(idArg(argv[0], 'id'), argv[1] ?? '', actor),
  'set-statement-rank': (argv, actor) =>
    setStatementRank(
      {
        id: idArg(argv[0], 'id'),
        rank: argv[1] ?? '',
        basisStatementId: optionalIdArg(argv[2], 'basis_statement_id'),
        basisClarificationId: optionalIdArg(argv[3], 'basis_clarification_id'),
        reason: argv[4] ?? '',
      },
      actor,
    ),
  'mark-fragment-nothing-to-record': (argv, actor) =>
    markFragmentNothingToRecord(idArg(argv[0], 'fragment_id'), argv[1] ?? '', actor, argv[2] || null),
  'add-identity-link': (argv, actor) =>
    addIdentityLink(idArg(argv[0], 'entity_a'), idArg(argv[1], 'entity_b'), argv[2] ?? '', actor),
  'resolve-identity-link': (argv, actor) =>
    resolveIdentityLink(idArg(argv[0], 'id'), argv[1] ?? '', argv[2] || null, actor),
};

export interface StatementFilter {
  subject_id?: number;
  fragment_id?: number;
  occurrence_id?: number;
  holder_id?: number;
  attribute?: string;
  as_of?: string;
  include_retracted?: boolean;
  limit?: number;
}

const STATEMENT_COLUMNS = [
  'id',
  'fragment_id',
  'said_at',
  'subject_id',
  'subject_as',
  'kind',
  'attribute',
  'object_id',
  'value',
  'content',
  'occurrence_id',
  'valid_from',
  'valid_to',
  'ended',
  'time_text',
  'holder_id',
  'hedged',
  'rank',
  'excerpt',
  'links',
  'retracted_at',
];

export function rankAsOfSql(alias: string, param: string): string {
  return `COALESCE((SELECT c.new_rank FROM statement_rank_changes c
                    LEFT JOIN statements b ON b.id = c.basis_statement_id
                    WHERE c.statement_id = ${alias}.id AND c.effective_at <= ${param}
                      AND b.retracted_at IS NULL
                    ORDER BY c.effective_at DESC, c.id DESC LIMIT 1), 'normal')`;
}

export function queryStatements(filter: StatementFilter): QueryTable {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  for (const key of ['subject_id', 'fragment_id', 'occurrence_id', 'holder_id'] as const) {
    if (filter[key] !== undefined) {
      if (!Number.isInteger(filter[key])) throw new ChronicleInvalidInputError(`${key} must be an integer`);
      where.push(`s.${key} = $${key}`);
      params[key] = filter[key];
    }
  }
  if (filter.attribute !== undefined) {
    where.push('s.attribute = $attribute');
    params.attribute = filter.attribute;
  }
  if (where.length === 0) {
    throw new ChronicleInvalidInputError(
      'give at least one of subject_id, fragment_id, occurrence_id, holder_id, attribute',
    );
  }
  if (filter.as_of !== undefined) {
    const bad = checkPartialDate(filter.as_of);
    if (bad) throw new ChronicleInvalidInputError(`as_of ${bad}`);
    where.push('s.said_at <= $as_of');
    params.as_of = upperBound(filter.as_of);
  }
  if (!filter.include_retracted) where.push('s.retracted_at IS NULL');
  const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
  const rankExpr = filter.as_of !== undefined ? rankAsOfSql('s', '$as_of') : 's.rank';
  const rows = getReadonlyDb()
    .prepare(
      `SELECT s.id, s.fragment_id, s.said_at, s.subject_id, s.subject_as, s.kind, s.attribute, s.object_id, s.value,
              s.content, s.occurrence_id, s.valid_from, s.valid_to, s.ended, s.time_text, s.holder_id, s.hedged,
              ${rankExpr} AS rank, s.excerpt,
              (SELECT group_concat(l.kind || ':' || l.to_id, ',') FROM statement_links l WHERE l.from_id = s.id) AS links,
              s.retracted_at
         FROM statements s
        WHERE ${where.join(' AND ')}
        ORDER BY s.said_at, s.id
        LIMIT ${limit}`,
    )
    .all(params) as Array<Record<string, unknown>>;
  return { columns: STATEMENT_COLUMNS, rows };
}

export function queryAttributes(): QueryTable {
  const rows = getReadonlyDb()
    .prepare('SELECT key, label, value_type, single_valued, description FROM attributes ORDER BY rowid')
    .all() as Array<Record<string, unknown>>;
  return { columns: ['key', 'label', 'value_type', 'single_valued', 'description'], rows };
}

export const STATEMENT_QUERY_OPS: Record<string, (argv: string[]) => QueryTable> = {
  'query-statements': (argv) => {
    const raw = parseJsonArg(argv[0], 'filter');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ChronicleInvalidInputError('filter must be a JSON object');
    }
    return queryStatements(raw as StatementFilter);
  },
  'query-attributes': () => queryAttributes(),
};
