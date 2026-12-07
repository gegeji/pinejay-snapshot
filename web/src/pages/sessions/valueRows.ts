export type RowKind =
  'text' | 'mono' | 'time' | 'link' | 'ref' | 'tags' | 'table' | 'chars' | 'fields' | 'list' | 'status';

export type RefKind = 'fragment' | 'statement' | 'entity' | 'event' | 'occurrence' | 'message';

export function refPath(kind: RefKind, id: string): string | null {
  if (!/^\d+$/.test(id)) return null;
  if (kind === 'fragment') return `/m/chronicle/fragment/${id}`;
  if (kind === 'entity') return `/m/chronicle/entity/${id}`;
  if (kind === 'event') return `/m/chronicle/event/${id}`;
  if (kind === 'occurrence') return `/m/chronicle/occurrence/${id}`;
  return null;
}

const REF_KEYS: Record<string, RefKind> = {
  fragment_id: 'fragment',
  statement_id: 'statement',
  message_id: 'message',
  entity_id: 'entity',
  event_id: 'event',
  occurrence_id: 'occurrence',
};

export interface ValueRow {
  path: string[];
  label: string;
  text: string;
  raw: string | null;
  list: string[] | null;
  kind: RowKind;
  href?: string;
  to?: string;
  tags?: string[];
  tagsTotal?: number;
  table?: { columns: string[]; rows: string[][]; failed?: boolean[][] };
  chars?: { n: number; full: string };
  fields?: { n: number; rows: ValueRow[] };
  tone?: 'danger' | 'positive' | null;
}

export interface FlattenOptions {
  label: (key: string) => string;
  enumText: (value: string) => string | null;
  boolText: (value: boolean) => string;
  scalarSeparator?: string;
  time: (iso: string) => string;
  duration: (ms: number) => string;
  chars: (n: number) => string;
  fieldCount: (n: number) => string;
  param: (n: number) => string;
  itemCount: (n: number) => string;
  ref: (kind: RefKind, id: string) => string;
  durationLabel?: string;
  collectIds?: string[];
}

const INTERNAL_KEY =
  /^(?:uuid|[a-z0-9_]*_uuid|hash|[a-z0-9_]*_hash|session_id|turn_id|call_id|agent_group_id|provider_turn_id|request_id|tool_use_id|parent_uuid)$/;
const STRICT_OPAQUE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|(?:toolu|msg|req|call|resp)_[A-Za-z0-9]{8,}|[a-z]+_[0-9a-f]{8,})$/;
const OPAQUE_ID = new RegExp(`${STRICT_OPAQUE.source.slice(0, -2)}|[A-Za-z0-9_-]{20,})$`);

const BIG_KEY = /^(?:raw_[a-z_]+|tool_calls|sdk_events|usage_json|html|[a-z_]*_json)$/;
const TIME_KEY = /(?:_at|^timestamp)$/;
const DURATION_KEY = /(?:_ms|^latency|^duration)$/;
const TOKEN_KEY = /^(?:tokens_[a-z_]+|[a-z_]*_tokens|cache_[a-z_]+)$/;
const COST_KEY = /^(?:cost_usd|cost)$/;
const CODE_KEY = /^(?:cmd|command|sql|diff|patch)$/;
const ADDRESS_KEY = /^(?:path|file_path|filename|url|[a-z_]+_url|[a-z_]+_path)$/;
const STATUS_KEY = /^(?:outcome|status|ok|exit_code|correctness)$/;

const MAX_BIG = 2000;
const MAX_LEAVES = 12;
const MAX_LEVELS = 2;
const TAG_LIMIT = 8;
const TAG_LENGTH = 24;
const TABLE_COLUMNS = 4;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

export function snakeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll('-', '_')
    .toLowerCase();
}

export function isHiddenField(key: string, value: unknown): boolean {
  const lower = snakeKey(key);
  if (INTERNAL_KEY.test(lower)) return true;
  if (typeof value !== 'string') return false;
  if (lower === 'id') return OPAQUE_ID.test(value);
  return lower.endsWith('_id') && STRICT_OPAQUE.test(value);
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseJsonContainer(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return value;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed !== null && typeof parsed === 'object' ? parsed : value;
  } catch {
    return value;
  }
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.every(isEmpty);
  return false;
}

function scalarText(value: string | number | boolean, options: FlattenOptions): string {
  return typeof value === 'boolean' ? options.boolText(value) : String(value);
}

function capped(text: string, options: FlattenOptions): string {
  return text.length > MAX_BIG ? options.chars(text.length) : text;
}

export function formatCost(value: number): string {
  if (value === 0) return '$0';
  return `$${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
}

function itemText(item: unknown, options: FlattenOptions): string {
  const parsed = parseJsonContainer(item);
  if (isScalar(parsed)) return capped(scalarText(parsed, options), options);
  const fields = record(parsed);
  if (fields) {
    const parts = Object.entries(fields)
      .filter(([key, value]) => isScalar(value) && !isHiddenField(key, value))
      .map(([, value]) => scalarText(value as string | number | boolean, options));
    if (parts.length > 0) return capped(parts.join(options.scalarSeparator ?? ' '), options);
  }
  return capped(JSON.stringify(parsed), options);
}

function leafCount(value: unknown): number {
  const parsed = parseJsonContainer(value);
  if (Array.isArray(parsed)) return parsed.filter((item) => !isEmpty(item)).length === 0 ? 0 : 1;
  const fields = record(parsed);
  if (!fields) return isEmpty(parsed) ? 0 : 1;
  return Object.entries(fields).reduce(
    (total, [key, child]) => (isHiddenField(key, child) ? total : total + leafCount(child)),
    0,
  );
}

export function compactNumber(value: number): string {
  const abs = Math.abs(value);
  const trim = (n: number) => (Math.round(n * 10) / 10).toString();
  if (abs >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(value / 1_000)}k`;
  return String(value);
}

function row(path: string[], text: string, extra: Partial<ValueRow> = {}): ValueRow {
  return { path, label: path.join(' '), text, raw: null, list: null, kind: 'text', ...extra };
}

function bigRow(path: string[], text: string, options: FlattenOptions): ValueRow {
  return row(path, options.chars(text.length), { kind: 'chars', chars: { n: text.length, full: text } });
}

function webAddress(value: string): string | null {
  if (!/^https?:\/\/\S+$/i.test(value)) return null;
  return value.replace(/^https?:\/\//i, '').replace(/\/$/, '');
}

const FAILED_STATES = new Set(['failed', 'failure', 'error']);

function cellText(value: unknown, options: FlattenOptions): string {
  const cell = parseJsonContainer(value);
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'string') return capped(options.enumText(cell) ?? cell, options);
  return scalarText(cell as number | boolean, options);
}

function tableOf(items: unknown[], options: FlattenOptions): ValueRow['table'] | null {
  if (items.length < 2) return null;
  const objects = items.map(record);
  if (objects.some((item) => item === null)) return null;
  const keySets = (objects as Record<string, unknown>[]).map((item) =>
    Object.keys(item)
      .filter((key) => !isHiddenField(key, item[key]))
      .join('\u0000'),
  );
  if (keySets.some((keys) => keys !== keySets[0]) || keySets[0] === '') return null;
  const first = objects[0] as Record<string, unknown>;
  const keys = Object.keys(first).filter((key) => !isHiddenField(key, first[key]));
  const allScalar = (objects as Record<string, unknown>[]).every((item) =>
    keys.every((key) => {
      const cell = parseJsonContainer(item[key]);
      return cell === null || isScalar(cell);
    }),
  );
  if (!allScalar) return null;
  const columns = keys.slice(0, TABLE_COLUMNS);
  return {
    columns: columns.map((key) => options.label(key)),
    rows: (objects as Record<string, unknown>[]).map((item) => columns.map((key) => cellText(item[key], options))),
    failed: (objects as Record<string, unknown>[]).map((item) =>
      columns.map((key) => FAILED_STATES.has(String(parseJsonContainer(item[key])))),
    ),
  };
}

function walkArray(
  items: unknown[],
  path: string[],
  rows: ValueRow[],
  options: FlattenOptions,
  positional: boolean,
): void {
  const parsed = items.map(parseJsonContainer).filter((item) => !isEmpty(item));
  if (parsed.length === 0) return;
  if (positional) {
    parsed.forEach((item, index) => {
      if (typeof item === 'string' && STRICT_OPAQUE.test(item)) {
        options.collectIds?.push(item);
        return;
      }
      walkValue(
        item,
        isScalar(item) || Array.isArray(item) ? [...path, options.param(index + 1)] : path,
        rows,
        options,
      );
    });
    return;
  }
  if (parsed.length === 1) return walkValue(parsed[0], path, rows, options);
  if (parsed.every(isScalar)) {
    const texts = parsed.map((item) => capped(scalarText(item as string | number | boolean, options), options));
    if (texts.every((text) => text.length <= TAG_LENGTH && !text.includes('\n'))) {
      rows.push(
        row(path, texts.join('、'), {
          kind: 'tags',
          tags: texts.slice(0, TAG_LIMIT),
          tagsTotal: texts.length,
        }),
      );
    } else rows.push(row(path, '', { kind: 'list', list: texts }));
    return;
  }
  const table = tableOf(parsed, options);
  if (table) {
    rows.push(row(path, '', { kind: 'table', table }));
    return;
  }
  rows.push(row(path, '', { kind: 'list', list: parsed.map((item) => itemText(item, options)) }));
}

function keyedScalar(key: string, value: string | number | boolean, path: string[], options: FlattenOptions): ValueRow {
  const lower = snakeKey(key);
  const refKind = REF_KEYS[lower];
  if (refKind && (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))) {
    const id = String(value);
    return row(path, options.ref(refKind, id), { kind: 'ref', to: refPath(refKind, id) ?? undefined });
  }
  if (lower === 'run_id' && (typeof value === 'number' || /^\d+$/.test(String(value)))) {
    return row(path, `#${value}`);
  }
  if (lower === 'fragments_processed' && typeof value === 'number') return row(path, options.itemCount(value));
  if (typeof value === 'number') {
    if (DURATION_KEY.test(lower)) {
      return row(options.durationLabel ? [...path.slice(0, -1), options.durationLabel] : path, options.duration(value));
    }
    if (TOKEN_KEY.test(lower)) return row(path, compactNumber(value));
    if (COST_KEY.test(lower)) return row(path, formatCost(value));
  }
  if (typeof value === 'string') {
    if (ADDRESS_KEY.test(lower)) {
      const address = webAddress(value);
      if (address) return row(path, address, { kind: 'link', href: value });
      return row(path, value, { kind: 'mono' });
    }
    if (CODE_KEY.test(lower) || lower === 'op') return row(path, value, { kind: 'mono' });
    if (TIME_KEY.test(lower) && ISO_TIME.test(value)) return row(path, options.time(value), { kind: 'time' });
  }
  return scalarRow(value, path, options);
}

function scalarRow(value: string | number | boolean, path: string[], options: FlattenOptions): ValueRow {
  if (typeof value === 'string') {
    const known = options.enumText(value);
    if (known !== null) return row(path, known, { raw: value, kind: 'status' });
    if (value.length > MAX_BIG) return bigRow(path, value, options);
    if (ISO_TIME.test(value) && value.includes('T')) return row(path, options.time(value), { kind: 'time' });
    const address = webAddress(value);
    if (address) return row(path, address, { kind: 'link', href: value });
  }
  return row(path, scalarText(value, options));
}

function walkValue(value: unknown, path: string[], rows: ValueRow[], options: FlattenOptions): void {
  const parsed = parseJsonContainer(value);
  if (isEmpty(parsed)) return;
  if (Array.isArray(parsed)) return walkArray(parsed, path, rows, options, false);
  const fields = record(parsed);
  if (fields) {
    const entries = Object.entries(fields);
    const total = leafCount(fields);
    if (path.length > 0 && (path.length >= MAX_LEVELS || total > MAX_LEAVES)) {
      const inner: ValueRow[] = [];
      walkFields(entries, [], inner, options);
      rows.push(row(path, options.fieldCount(total), { kind: 'fields', fields: { n: total, rows: inner } }));
      return;
    }
    walkFields(entries, path, rows, options);
    return;
  }
  if (!isScalar(parsed)) return;
  rows.push(scalarRow(parsed, path, options));
}

function walkFields(entries: [string, unknown][], path: string[], rows: ValueRow[], options: FlattenOptions): void {
  for (const [key, child] of entries) {
    if (isHiddenField(key, child)) {
      const text = typeof child === 'string' || typeof child === 'number' ? String(child) : null;
      if (text) options.collectIds?.push(text);
      continue;
    }
    if (isEmpty(child)) continue;
    const lower = snakeKey(key);
    const next = [...path, options.label(key)];
    const parsed = parseJsonContainer(child);
    if (lower === 'argv' && Array.isArray(parsed)) {
      walkArray(parsed, path, rows, options, true);
      continue;
    }
    if (BIG_KEY.test(lower)) {
      const text = typeof child === 'string' ? child : JSON.stringify(child);
      rows.push(bigRow(next, text, options));
      continue;
    }
    if (isScalar(parsed)) {
      const built = keyedScalar(key, parsed, next, options);
      if (STATUS_KEY.test(lower) && built.kind === 'text' && typeof parsed === 'string') built.kind = 'status';
      rows.push(built);
      continue;
    }
    const before = rows.length;
    walkValue(parsed, next, rows, options);
    const added = rows.slice(before);
    if (added.length > 0 && typeof child === 'string' && child.length > MAX_BIG) {
      rows.splice(before, added.length, bigRow(next, child, options));
    }
  }
}

export function flattenValue(value: unknown, options: FlattenOptions): ValueRow[] {
  const rows: ValueRow[] = [];
  walkValue(value, [], rows, options);
  return rows;
}

export function flattenWithIds(value: unknown, options: FlattenOptions): { rows: ValueRow[]; ids: string[] } {
  const ids: string[] = [];
  const rows = flattenValue(value, { ...options, collectIds: ids });
  return { rows, ids };
}

export function inlineResult(value: unknown, options: FlattenOptions): { text: string; raw: string | null } | null {
  const parsed = parseJsonContainer(value);
  if (typeof parsed === 'string') {
    return parsed.length <= 60 && !parsed.includes('\n') ? { text: parsed, raw: null } : null;
  }
  if (isScalar(parsed)) return { text: scalarText(parsed, options), raw: null };
  const rows = flattenValue(parsed, options);
  if (rows.length === 0 || rows.length > 2 || rows.some((row) => row.kind !== 'text' && row.kind !== 'status')) {
    return null;
  }
  if (rows.some((row) => row.text.length > 40)) return null;
  const known = rows.find((row) => row.raw !== null);
  return { text: rows.map((row) => row.text).join(' '), raw: known?.raw ?? null };
}
