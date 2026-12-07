import type { AcceptanceCondition, ItemStatus, WorkItem } from './types.js';

export interface HistoryMeta {
  at: string;
  from: ItemStatus | null;
  to: ItemStatus;
  reason: string | null;
}

export interface SnapshotRow extends HistoryMeta {
  snapshot?: WorkItem;
}

export interface DiffRow extends HistoryMeta {
  v: 2;
  set: Record<string, unknown>;
  order?: string[];
  acceptance?: Array<string | AcceptanceCondition>;
}

export type StoredHistoryRow = SnapshotRow | DiffRow;

export type MaterializedRow = SnapshotRow;

const canonical = (value: unknown) => JSON.stringify(value);

export function isDiffRow(row: StoredHistoryRow): row is DiffRow {
  return (row as DiffRow).v === 2;
}

function conditionIds(conditions: unknown): string[] | null {
  if (!Array.isArray(conditions)) return null;
  const ids = conditions.map((condition) => (condition as AcceptanceCondition | null)?.id);
  if (ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) return null;
  return ids as string[];
}

const stored = (item: WorkItem) => JSON.parse(JSON.stringify(item)) as Record<string, unknown>;

function diff(previous: WorkItem | null, next: WorkItem, meta: HistoryMeta): DiffRow {
  const before = previous ? stored(previous) : {};
  const after = stored(next);
  const set: Record<string, unknown> = {};
  for (const key of Object.keys(after))
    if (!previous || !(key in before) || canonical(before[key]) !== canonical(after[key])) set[key] = after[key];
  const row: DiffRow = { v: 2, ...meta, set };
  const order = Object.keys(after);
  if (!previous || canonical(Object.keys(before)) !== canonical(order)) row.order = order;
  if (previous && 'acceptance' in set && conditionIds(before.acceptance) && conditionIds(after.acceptance)) {
    const old = new Map((before.acceptance as AcceptanceCondition[]).map((condition) => [condition.id, condition]));
    row.acceptance = (after.acceptance as AcceptanceCondition[]).map((condition) =>
      old.has(condition.id) && canonical(old.get(condition.id)) === canonical(condition) ? condition.id : condition,
    );
    delete set.acceptance;
  }
  return row;
}

export function applyRow(previous: WorkItem | null, row: StoredHistoryRow): WorkItem | null {
  if (!isDiffRow(row)) return row.snapshot ?? previous;
  const before = (previous ?? {}) as unknown as Record<string, unknown>;
  const order = row.order ?? Object.keys(before);
  const out: Record<string, unknown> = {};
  for (const key of order) {
    if (key in row.set) out[key] = row.set[key];
    else if (key === 'acceptance' && row.acceptance) {
      const old = new Map(((before.acceptance ?? []) as AcceptanceCondition[]).map((c) => [c.id, c]));
      out[key] = row.acceptance.map((entry) => {
        if (typeof entry !== 'string') return entry;
        const condition = old.get(entry);
        if (!condition) throw new Error(`History row at ${row.at} names unknown condition ${entry}`);
        return condition;
      });
    } else if (key in before) out[key] = before[key];
    else throw new Error(`History row at ${row.at} keeps field ${key} that the item did not have`);
  }
  return out as unknown as WorkItem;
}

export function historyRow(previous: WorkItem | null, next: WorkItem, meta: HistoryMeta): StoredHistoryRow {
  const row = diff(previous, next, meta);
  try {
    if (canonical(applyRow(previous, row)) === canonical(next)) return row;
  } catch {}
  return { ...meta, snapshot: next };
}

export function materialize(rows: StoredHistoryRow[]): MaterializedRow[] {
  let state: WorkItem | null = null;
  return rows.map((row) => {
    const { at, from, to, reason } = row;
    if (!isDiffRow(row) && !row.snapshot) return { at, from, to, reason };
    state = applyRow(state, row);
    return { at, from, to, reason, snapshot: state! };
  });
}

export function foldRows(rows: StoredHistoryRow[]): WorkItem | null {
  let state: WorkItem | null = null;
  for (const row of rows) state = applyRow(state, row);
  return state;
}
