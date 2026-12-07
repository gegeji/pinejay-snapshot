const SQLITE_NAIVE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/;

export function parseSqliteTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = SQLITE_NAIVE.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export function toIsoInstant(value: string | null | undefined): string | null {
  const parsed = parseSqliteTime(value);
  return parsed === null ? null : new Date(parsed).toISOString();
}

export function compareNewestFirst(a: string | null | undefined, b: string | null | undefined): number {
  const left = parseSqliteTime(a);
  const right = parseSqliteTime(b);
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return right - left;
}
