import { isMultiSection, useChronicleQuery } from './useChronicleQuery';

export type CheckGroup = 'screen' | 'entity' | 'rule';
const CHECK_GROUPS: readonly CheckGroup[] = ['screen', 'entity', 'rule'];

export interface ChecksSummary {
  waiting: number;
  waitingOldest: string | null;
  system: number;
  systemStates: Record<string, number>;
  fixed30d: number;
  fixedToday: number;
  fixedLimit: number;
  autofixPaused: boolean;
  statementsChecked: number;
  statementsTotal: number;
  statementsHolding: number;
  statementsPerDay: number;
  callsToday: number;
  callsLimit: number;
  sampled30d: number;
  sampleMissed30d: number;
}

export interface ProgressRow {
  group: CheckGroup;
  covered: number;
  total: number;
  buckets: Record<string, number>;
  lastCheckedAt: string | null;
}

type Row = Record<string, unknown>;
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
function json<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
const rowsOf = (payload: unknown, heading: string): Row[] =>
  isMultiSection(payload) ? ((payload.sections.find((s) => s.heading === heading)?.table.rows ?? []) as Row[]) : [];

export function useChecksHome() {
  const q = useChronicleQuery('/api/chronicle/checks/home');
  const s = rowsOf(q.payload, 'Summary')[0];
  const summary: ChecksSummary | null = s
    ? {
        waiting: num(s.waiting),
        waitingOldest: text(s.waiting_oldest),
        system: num(s.system),
        systemStates: json<Record<string, number>>(s.system_states, {}),
        fixed30d: num(s.fixed_30d),
        fixedToday: num(s.fixed_today),
        fixedLimit: num(s.fixed_limit),
        autofixPaused: s.autofix_paused === 1 || s.autofix_paused === true,
        statementsChecked: num(s.statements_checked),
        statementsTotal: num(s.statements_total),
        statementsHolding: num(s.statements_holding),
        statementsPerDay: num(s.statements_per_day),
        callsToday: num(s.calls_today),
        callsLimit: num(s.calls_limit),
        sampled30d: num(s.sampled_30d),
        sampleMissed30d: num(s.sample_missed_30d),
      }
    : null;
  const progress: ProgressRow[] = rowsOf(q.payload, 'Progress')
    .filter((r) => (CHECK_GROUPS as readonly unknown[]).includes(r.group))
    .map((r) => ({
      group: r.group as CheckGroup,
      covered: num(r.covered),
      total: num(r.total),
      buckets: json<Record<string, number>>(r.buckets, {}),
      lastCheckedAt: text(r.last_checked_at),
    }));
  return { ...q, summary, progress };
}
