import { legacyEventIds } from './helpers.js';

export interface ClarificationScopeRow {
  request_type: string;
  source_fragment_ids: string | null;
  related_entity_ids: string | null;
  related_targets?: string | null;
}

export function canonicalIdSet(raw: string | null | undefined): number[] | null {
  if (raw === null || raw === undefined || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const ids = parsed.map((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v));
  if (!ids.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return [...new Set(ids as number[])].sort((a, b) => a - b);
}

function sameSet(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function compatible(a: string | null, b: string | null): boolean {
  const x = canonicalIdSet(a);
  const y = canonicalIdSet(b);
  if (x === null || y === null) return false;
  return x.length === 0 || y.length === 0 || sameSet(x, y);
}

export function sameClarificationScope(a: ClarificationScopeRow, b: ClarificationScopeRow): boolean {
  if (a.request_type !== b.request_type) return false;
  const fa = canonicalIdSet(a.source_fragment_ids);
  const fb = canonicalIdSet(b.source_fragment_ids);
  if (fa === null || fb === null || fa.length === 0 || !sameSet(fa, fb)) return false;
  return (
    compatible(a.related_entity_ids, b.related_entity_ids) &&
    compatible(JSON.stringify(legacyEventIds(a.related_targets)), JSON.stringify(legacyEventIds(b.related_targets)))
  );
}

export function holdsPanelAnswer(resolutionNote: string | null | undefined): boolean {
  if (!resolutionNote) return false;
  try {
    const v = JSON.parse(resolutionNote) as { kind?: unknown } | null;
    return v !== null && typeof v === 'object' && v.kind === 'panel-answer';
  } catch {
    return false;
  }
}

function contextObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (raw === null || raw === undefined || raw.trim() === '') return {};
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function mergeClarificationContext(
  survivor: string | null | undefined,
  other: string | null | undefined,
): { value: string; changed: boolean } | null {
  const a = contextObject(survivor);
  const b = contextObject(other);
  if (a === null || b === null) return null;
  const merged: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (key === 'pending_statements' || key === 'statement_ids') {
      if (!Array.isArray(value)) {
        if (!(key in merged)) merged[key] = value;
        continue;
      }
      const base = Array.isArray(merged[key]) ? (merged[key] as unknown[]) : [];
      const seen = new Set(base.map((v) => JSON.stringify(v)));
      merged[key] = [...base, ...value.filter((v) => !seen.has(JSON.stringify(v)))];
    } else if (!(key in merged)) merged[key] = value;
  }
  const next = JSON.stringify(merged);
  return { value: next, changed: next !== JSON.stringify(a) };
}
