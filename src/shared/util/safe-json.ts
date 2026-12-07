import type { z } from 'zod';

import type { ReadResult } from '../types/read-result.js';

export function safeJsonParse(raw: string): ReadResult<unknown> {
  try {
    return { value: JSON.parse(raw), err: null };
  } catch (err) {
    return { value: null, err: err instanceof Error ? err : new Error(String(err)) };
  }
}

export function safeJsonDecode<Schema extends z.ZodType>(raw: string, schema: Schema): ReadResult<z.output<Schema>> {
  const parsed = safeJsonParse(raw);
  if (parsed.err) return { value: null, err: parsed.err };
  const decoded = schema.safeParse(parsed.value);
  if (decoded.success) return { value: decoded.data, err: null };
  return { value: null, err: new Error(`unexpected JSON shape: ${describeIssues(decoded.error.issues)}`) };
}

export function describeIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => (issue.path.length ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
