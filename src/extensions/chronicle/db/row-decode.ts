import type { Database } from 'better-sqlite3';
import { z } from 'zod';

import { log } from '../../../shared/log.js';

export function decodeIssues(error: z.ZodError): { columns: string[]; reason: string } {
  const issues = error.issues.map((issue) => {
    const column = issue.path.map(String).join('.') || '(row)';
    const what = issue.code === 'invalid_type' ? `expected ${issue.expected}` : issue.code;
    return { column, reason: `${column}: ${what}` };
  });
  return { columns: [...new Set(issues.map((i) => i.column))], reason: issues.map((i) => i.reason).join('; ') };
}

export function decodeRow<S extends z.ZodType>(schema: S, row: unknown, query: string): z.output<S> {
  const parsed = schema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error(`chronicle ${query}: a column did not decode (${decodeIssues(parsed.error).reason})`);
}

export function decodeOptionalRow<S extends z.ZodType>(
  schema: S,
  row: unknown,
  query: string,
): z.output<S> | undefined {
  return row === undefined ? undefined : decodeRow(schema, row, query);
}

export function decodeRows<S extends z.ZodType>(schema: S, rows: unknown[], query: string): Array<z.output<S>> {
  const decoded: Array<z.output<S>> = [];
  const columns = new Set<string>();
  let skipped = 0;
  let reason = '';
  for (const row of rows) {
    const parsed = schema.safeParse(row);
    if (parsed.success) {
      decoded.push(parsed.data);
      continue;
    }
    skipped++;
    const issues = decodeIssues(parsed.error);
    for (const column of issues.columns) columns.add(column);
    reason ||= issues.reason;
  }
  if (skipped > 0) {
    log.warn('chronicle rows skipped: a column did not decode', { query, skipped, columns: [...columns], reason });
  }
  return decoded;
}

function isPlainRow(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function plainRows(rows: unknown[], query: string): Array<Record<string, unknown>> {
  if (!rows.every(isPlainRow)) throw new Error(`chronicle ${query}: a row is not a column map`);
  return rows;
}

export function decodeJson<S extends z.ZodType>(schema: S, text: string, table: string, column: string): z.output<S> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error(`chronicle ${table}.${column}: not valid JSON`, { cause });
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`chronicle ${table}.${column}: ${decodeIssues(parsed.error).reason}`);
  return parsed.data;
}

export const COUNT_N = z.object({ n: z.number() });

export function dbVersionMarker(db: Database): string {
  return `${String(db.pragma('data_version', { simple: true }))}:${String(
    (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n,
  )}`;
}
