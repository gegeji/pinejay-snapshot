export class ChronicleInvalidInputError extends Error {
  readonly code = 'CHRONICLE_INVALID_INPUT' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ChronicleInvalidInputError';
  }
}

function toSecondIso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function nowIso(): string {
  return toSecondIso(new Date());
}

function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function todayLocalDate(): string {
  return formatLocalDate(new Date());
}

export function nullableText(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && v.length === 0) return null;
  return v;
}

export function requireIsoTimestamp(name: string, value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    throw new Error(`${name} must be an ISO timestamp (YYYY-MM-DDTHH:MM:SSZ); got: ${value}`);
  }
  return value;
}

export function requireOptionalIsoTimestamp(name: string, value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return requireIsoTimestamp(name, value);
}

export function requirePositiveInteger(name: string, value: string | number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer; got: ${value}`);
  }
  return n;
}

export function nullableJsonText(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && (v.length === 0 || v === 'null')) return null;
  return v;
}

export function requireJsonText(
  name: string,
  value: string | null | undefined,
  expect: 'array' | 'any' = 'any',
): string | null {
  const raw = nullableJsonText(value);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const preview = raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
    throw new Error(
      `${name} must be valid JSON; got "${preview}". Did a flag name or the neighbouring argument land in the ${name} slot?`,
      { cause: err },
    );
  }
  if (expect === 'array' && !Array.isArray(parsed)) {
    const preview = raw.length > 60 ? `${raw.slice(0, 60)}…` : raw;
    throw new Error(
      `${name} must be a JSON array; got "${preview}". Did a flag name or the neighbouring argument land in the ${name} slot?`,
    );
  }
  return raw;
}

export function isoPlusDays(fromIso: string, days: number): string {
  const base = new Date(fromIso);
  base.setUTCDate(base.getUTCDate() + days);
  return toSecondIso(base);
}

export function isoPlusHours(fromIso: string, hours: number): string {
  const base = new Date(fromIso);
  base.setUTCHours(base.getUTCHours() + hours);
  return toSecondIso(base);
}

export function daysAgoLocalDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return formatLocalDate(d);
}

export function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => x !== null && x !== undefined).map(String) : [];
  } catch {
    return [];
  }
}

export function pairKey(a: number, b: number): string {
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

export function auditReason(op: string, rationale: string | null | undefined): string {
  const r = typeof rationale === 'string' ? rationale.trim() : '';
  return r ? `${op} — ${r}` : op;
}

export function argvAt(argv: string[], i: number, name: string): string {
  const v = argv[i];
  if (v === undefined) throw new Error(`${name} required`);
  return v;
}

export const EVENT_CONFIDENCE_VALUES = ['reported', 'inferred', 'disputed', 'uncertain'] as const;

export const SOURCE_FLAG_NAMES = ['self', 'hearsay', 'archival', 'ai_generated'] as const;
export type SourceFlagName = (typeof SOURCE_FLAG_NAMES)[number];

export interface SourceFlags {
  isSelf: boolean;
  isHearsay: boolean;
  isArchival: boolean;
  isAiGenerated: boolean;
}

const SOURCE_FLAG_KEY: Record<SourceFlagName, keyof SourceFlags> = {
  self: 'isSelf',
  hearsay: 'isHearsay',
  archival: 'isArchival',
  ai_generated: 'isAiGenerated',
};

export function parseSourceFlagsCsv(csv: string | null | undefined): SourceFlags {
  const flags: SourceFlags = { isSelf: false, isHearsay: false, isArchival: false, isAiGenerated: false };
  const v = nullableText(csv ?? null);
  if (v === null) {
    flags.isSelf = true;
    return flags;
  }
  for (const token of v.split(',')) {
    const name = token.trim();
    if (!(SOURCE_FLAG_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `source flags must be a comma-separated list of ${SOURCE_FLAG_NAMES.join('|')}; got "${v}". ` +
          `Did a topic word or category land in the source-flags slot?`,
      );
    }
    flags[SOURCE_FLAG_KEY[name as SourceFlagName]] = true;
  }
  return flags;
}

export function assertBooleanFlagValue(field: string, value: string): '0' | '1' {
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return '1';
  if (normalized === '0' || normalized === 'false') return '0';
  throw new Error(`${field} must be 0/1/true/false; got "${value}". Did a topic word land in this slot?`);
}

export function deriveEventSourceType(flags: SourceFlags): SourceFlagName {
  if (flags.isAiGenerated) return 'ai_generated';
  if (flags.isHearsay) return 'hearsay';
  if (flags.isArchival) return 'archival';
  return 'self';
}

export function pageParam(raw: unknown, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max)
    throw new ChronicleInvalidInputError(`${name} must be an integer from ${min} to ${max}`);
  return raw;
}

export function pageFlag(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new ChronicleInvalidInputError(`${name} must be an integer from ${min} to ${max}`);
  return pageParam(Number(raw), name, fallback, min, max);
}

export function isCalendarDay(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const parsed = new Date(`${raw}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw;
}

export function requestAboutEntitySql(alias: string, param: string): string {
  return `(EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${alias}.related_entity_ids) THEN ${alias}.related_entity_ids ELSE '[]' END)
                 WHERE CAST(value AS INTEGER) = ${param})
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${alias}.related_targets) THEN ${alias}.related_targets ELSE '[]' END)
                 WHERE json_extract(value, '$.type') IN ('entity','occurrence')
                   AND CAST(json_extract(value, '$.id') AS INTEGER) = ${param}))`;
}

const targetsOf = (alias: string): string =>
  `json_each(CASE WHEN json_valid(${alias}.related_targets) THEN ${alias}.related_targets ELSE '[]' END)`;

export function legacyEventIdsSql(alias: string): string {
  return `(SELECT COALESCE(json_group_array(event_id), '[]') FROM (
             SELECT DISTINCT CAST(json_extract(t.value, '$.legacy_event_id') AS INTEGER) AS event_id
               FROM ${targetsOf(alias)} t WHERE json_extract(t.value, '$.legacy_event_id') IS NOT NULL))`;
}

export function legacyEventsSql(alias: string, withTitles: string): string {
  return `(SELECT COALESCE(json_group_array(json_object(
             'id', ids.event_id,
             'label', COALESCE(m.title, '事件 #' || ids.event_id),
             'sub', m.event_date,
             'title', m.title)), '[]')
             FROM (SELECT DISTINCT CAST(json_extract(t.value, '$.legacy_event_id') AS INTEGER) AS event_id
                     FROM ${targetsOf(alias)} t WHERE json_extract(t.value, '$.legacy_event_id') IS NOT NULL) ids
             LEFT JOIN (SELECT event_id, MAX(title) AS title, MAX(event_date) AS event_date
                          FROM legacy_event_map GROUP BY event_id) m
               ON m.event_id = ids.event_id AND ${withTitles})`;
}

export function mentionsLegacyEventSql(alias: string, param: string): string {
  return `EXISTS (SELECT 1 FROM ${targetsOf(alias)} t
                   WHERE CAST(json_extract(t.value, '$.legacy_event_id') AS INTEGER) = ${param})`;
}

export function legacyEventIds(relatedTargets: string | null | undefined): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(relatedTargets || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const ids = parsed.map((t) => Number((t as { legacy_event_id?: unknown } | null)?.legacy_event_id));
  return [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
}
