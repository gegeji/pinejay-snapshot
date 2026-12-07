import { createHash } from 'node:crypto';

import { registerRowFingerprint } from './db/row-fingerprints.js';

export const RECORD_TEXT_INTEGRITY_RULE_VERSION = 'record-text-integrity-v1';

const MAX_FINDINGS_PER_RECORD = 20;
const EXCERPT_CHARS = 120;

export interface RecordTextFinding {
  column: string;
  flag: string;
  excerpt: string;
}

export interface RecordTextIntegrityResult {
  targetTable: string;
  targetId: number;
  inputFingerprint: string;
  statuses: string[];
  findings: RecordTextFinding[];
}

type ScannedColumns = Record<string, { text: string[]; json: string[] }>;

export const SCANNED_COLUMNS: ScannedColumns = {
  entities: { text: ['canonical_name', 'display_name'], json: ['aliases'] },
  statements: { text: ['content', 'excerpt'], json: [] },
  entity_names: { text: ['name'], json: [] },
};

function recordFingerprintSql(spec: { text: string[]; json: string[] }): string {
  const columns = [...spec.text, ...spec.json].map((c) => `COALESCE(x.${c}, '')`).join(` || char(30) || `);
  return `chronicle_sha256('${RECORD_TEXT_INTEGRITY_RULE_VERSION}' || char(31) || ${columns})`;
}

for (const [table, spec] of Object.entries(SCANNED_COLUMNS)) {
  registerRowFingerprint({
    store: 'record_text_integrity',
    table,
    columns: [...spec.text, ...spec.json],
    expression: recordFingerprintSql(spec),
  });
}

const CHAR_RULES: Array<{ flag: string; re: RegExp }> = [
  { flag: 'replacement_char', re: /\uFFFD/ },
  // eslint-disable-next-line no-control-regex -- matching control characters IS this rule.
  { flag: 'control_char', re: /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/ },
  { flag: 'lone_surrogate', re: /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/ },
  { flag: 'private_use', re: /[\uE000-\uF8FF]/ },
  { flag: 'mojibake_latin1', re: /[\u00C0-\u00FF][\u0080-\u00BF\u2018-\u201D\u20AC\u2122]/ },
  { flag: 'invisible_char', re: /[\u00A0\u200B\u2060\uFEFF]/ },
  {
    flag: 'invisible_char',
    // eslint-disable-next-line no-misleading-character-class -- neighbour test, not a grapheme match
    re: /(?<![\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F])[\u200C\u200D]|[\u200C\u200D](?![\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F])/u,
  },
  { flag: 'literal_escape', re: /\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}/ },
  { flag: 'html_entity', re: /&(?:amp|lt|gt|quot|apos|nbsp|#\d{2,5}|#x[0-9a-fA-F]{2,4});/ },
  { flag: 'repeated_char', re: /(.)\1{7,}/ },
];

const PLACEHOLDER_RE = /^(?:未知|不详|N\/A|NA|TODO|待补充|待定|暂无|无|null|undefined|-{1,3}|—)$/i;

const PLACEHOLDER_COLUMNS = new Set(['canonical_name', 'display_name', 'title', 'content', 'aspect']);

const TRUNCATED_TAIL_RE = /[，、：；,:;(（[【“「『《]$/;

const OPEN_TO_CLOSE: Record<string, string> = {
  '「': '」',
  '『': '』',
  '（': '）',
  '《': '》',
  '【': '】',
  '(': ')',
  '[': ']',
  '“': '”',
};
const CLOSERS = new Set(Object.values(OPEN_TO_CLOSE));

const ENUM_LABEL_RE = /(?:^|[\s；;、，,。：:])[0-9０-９a-zA-Z一二三四五六七八九十]{1,3}$/;

export function unmatchedDelimiters(text: string): Array<{ char: string; index: number }> {
  const stack: Array<{ char: string; index: number }> = [];
  const problems: Array<{ char: string; index: number }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (OPEN_TO_CLOSE[ch]) {
      stack.push({ char: ch, index: i });
      continue;
    }
    if (!CLOSERS.has(ch)) continue;
    const top = stack[stack.length - 1];
    if (top && OPEN_TO_CLOSE[top.char] === ch) {
      stack.pop();
      continue;
    }
    if (!top && ENUM_LABEL_RE.test(text.slice(Math.max(0, i - 4), i))) continue;
    problems.push({ char: ch, index: i });
  }
  return [...problems, ...stack];
}

const REPEAT_MIN_LEN = 16;
const REPEAT_MIN_TIMES = 4;

export function repeatedSpan(text: string): string | null {
  if (text.length < REPEAT_MIN_LEN * REPEAT_MIN_TIMES) return null;
  for (let len = Math.min(120, Math.floor(text.length / REPEAT_MIN_TIMES)); len >= REPEAT_MIN_LEN; len -= 2) {
    const counts = new Map<string, number>();
    for (let i = 0; i + len <= text.length; i++) {
      const seg = text.slice(i, i + len);
      if (/^\s*$/.test(seg)) continue;
      const n = (counts.get(seg) ?? 0) + 1;
      if (n >= REPEAT_MIN_TIMES) return seg;
      counts.set(seg, n);
    }
  }
  return null;
}

function excerptAround(text: string, index: number): string {
  const start = Math.max(0, index - EXCERPT_CHARS / 2);
  return text.slice(start, start + EXCERPT_CHARS);
}

export function inspectTextValue(column: string, value: string): RecordTextFinding[] {
  const findings: RecordTextFinding[] = [];
  const reported = new Set<string>();
  for (const { flag, re } of CHAR_RULES) {
    if (reported.has(flag)) continue;
    const m = re.exec(value);
    if (m) {
      reported.add(flag);
      findings.push({ column, flag, excerpt: excerptAround(value, m.index) });
    }
  }
  const span = repeatedSpan(value);
  if (span) findings.push({ column, flag: 'repeated_span', excerpt: span.slice(0, EXCERPT_CHARS) });
  for (const problem of unmatchedDelimiters(value)) {
    findings.push({ column, flag: 'unbalanced_delimiter', excerpt: excerptAround(value, problem.index) });
    break;
  }
  const trimmed = value.trim();
  if (TRUNCATED_TAIL_RE.test(trimmed)) {
    findings.push({ column, flag: 'truncated_tail', excerpt: trimmed.slice(-EXCERPT_CHARS) });
  }
  if (PLACEHOLDER_COLUMNS.has(column) && PLACEHOLDER_RE.test(trimmed)) {
    findings.push({ column, flag: 'placeholder_value', excerpt: trimmed });
  }
  return findings;
}

function jsonStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) jsonStrings(item, out);
}

export function inspectJsonValue(column: string, raw: string): RecordTextFinding[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [{ column, flag: 'invalid_json', excerpt: raw.slice(0, EXCERPT_CHARS) }];
  }
  const findings: RecordTextFinding[] = [];
  const strings: string[] = [];
  jsonStrings(parsed, strings);
  for (const s of strings) findings.push(...inspectTextValue(column, s));
  return findings;
}

export function inspectRecord(
  targetTable: string,
  targetId: number,
  row: Record<string, unknown>,
): RecordTextIntegrityResult {
  const spec = SCANNED_COLUMNS[targetTable];
  const findings: RecordTextFinding[] = [];
  const fingerprintParts: string[] = [];

  for (const column of spec?.text ?? []) {
    const value = row[column];
    fingerprintParts.push(`${column}=${value == null ? '' : String(value)}`);
    if (typeof value === 'string' && value !== '') findings.push(...inspectTextValue(column, value));
  }
  for (const column of spec?.json ?? []) {
    const value = row[column];
    fingerprintParts.push(`${column}=${value == null ? '' : String(value)}`);
    if (typeof value === 'string' && value !== '') findings.push(...inspectJsonValue(column, value));
  }

  const bounded = findings.slice(0, MAX_FINDINGS_PER_RECORD);
  return {
    targetTable,
    targetId,
    inputFingerprint: createHash('sha256')
      .update(JSON.stringify([targetTable, targetId, fingerprintParts]))
      .digest('hex'),
    statuses: [...new Set(bounded.map((f) => f.flag))],
    findings: bounded,
  };
}
