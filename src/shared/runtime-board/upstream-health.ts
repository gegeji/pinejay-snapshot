import { getDb } from '../db/connection.js';
import { recordRuntimeEvent } from '../db/runtime-events.js';
import { log } from '../log.js';
import { resetSourceBreakers } from './source-breaker.js';

export const UPSTREAM_FAILURE_CLASSES = ['timeout', 'http-4xx', 'http-5xx', 'network', 'parse'] as const;
export type UpstreamFailureClass = (typeof UPSTREAM_FAILURE_CLASSES)[number];

export const FAILURES_TO_DEGRADE = 3;
export const MAX_DEGRADED_PER_HOUR = 3;

interface Ledger {
  failures: number;
  failedSince: string | null;
  lastSuccessAt: string | null;
  open: boolean | null;
}

interface HourWindow {
  hourStart: string;
  suppressed: number;
}

const ledgers = new Map<string, Ledger>();
const windows = new Map<string, HourWindow>();

interface HourBudget {
  hourStart: string;
  written: number;
}
const budgets = new Map<string, HourBudget>();
const heldBack = new Map<string, number>();

function ledgerOf(source: string): Ledger {
  let ledger = ledgers.get(source);
  if (!ledger) ledgers.set(source, (ledger = { failures: 0, failedSince: null, lastSuccessAt: null, open: null }));
  return ledger;
}

function hourStart(iso: string): string {
  const d = new Date(iso);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

function lastEventKind(source: string): string | undefined {
  const row = getDb()
    .prepare(
      `SELECT kind FROM runtime_events
        WHERE kind IN ('observability.upstream-degraded', 'observability.upstream-recovered')
          AND json_extract(detail_json, '$.source') = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(source) as { kind: string } | undefined;
  return row?.kind;
}

export interface UpstreamResult {
  source: string;
  host: string;
  failureClass: UpstreamFailureClass | null;
  status: number | null;
  error: string;
  now?: string;
}

function record(result: UpstreamResult): void {
  const now = result.now ?? new Date().toISOString();
  const ledger = ledgerOf(result.source);
  if (result.failureClass === null) {
    const failures = ledger.failures;
    const failedSince = ledger.failedSince;
    ledger.failures = 0;
    ledger.failedSince = null;
    ledger.lastSuccessAt = now;
    if (ledger.open === null) {
      if (failures < FAILURES_TO_DEGRADE && lastEventKind(result.source) !== 'observability.upstream-degraded') {
        ledger.open = false;
        return;
      }
      ledger.open = lastEventKind(result.source) === 'observability.upstream-degraded';
    }
    if (!ledger.open) return;
    ledger.open = false;
    for (const key of [...windows.keys()]) {
      if (key.startsWith(`${result.source}\u0000`)) windows.delete(key);
    }
    recordRuntimeEvent({
      severity: 'info',
      summary: `Upstream source recovered: ${result.source}`,
      occurredAt: now,
      detail: {
        kind: 'observability.upstream-recovered',
        source: result.source,
        host: result.host,
        failures,
        failedSince,
        lastSuccessAt: now,
        error: '',
      },
    });
    return;
  }

  ledger.failures += 1;
  ledger.failedSince ??= now;
  if (ledger.failures < FAILURES_TO_DEGRADE) return;
  const signature = `${result.source}\u0000${result.failureClass}`;
  const bucket = hourStart(now);
  const window = windows.get(signature);
  if (window && window.hourStart === bucket) {
    window.suppressed += 1;
    return;
  }
  let budget = budgets.get(result.source);
  if (!budget || budget.hourStart !== bucket) budgets.set(result.source, (budget = { hourStart: bucket, written: 0 }));
  if (budget.written >= MAX_DEGRADED_PER_HOUR) {
    heldBack.set(result.source, (heldBack.get(result.source) ?? 0) + 1);
    return;
  }
  budget.written += 1;
  const suppressedEarlier = (window?.suppressed ?? 0) + (heldBack.get(result.source) ?? 0);
  heldBack.delete(result.source);
  windows.set(signature, { hourStart: bucket, suppressed: 0 });
  ledger.open = true;
  recordRuntimeEvent({
    severity: 'warn',
    summary: `Upstream source failing (${result.failureClass}) ${ledger.failures} times in a row: ${result.source}`,
    occurredAt: now,
    detail: {
      kind: 'observability.upstream-degraded',
      source: result.source,
      host: result.host,
      failureClass: result.failureClass,
      failures: ledger.failures,
      failedSince: ledger.failedSince,
      lastSuccessAt: ledger.lastSuccessAt,
      status: result.status,
      suppressedEarlier,
      error: result.error,
    },
  });
}

export function recordUpstreamResult(result: UpstreamResult): void {
  try {
    record(result);
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (failure) {
    log.warn('Upstream source health not recorded', {
      source: result.source,
      error: failure instanceof Error ? failure.message : String(failure),
    });
  }
}

export function resetUpstreamHealth(): void {
  ledgers.clear();
  windows.clear();
  budgets.clear();
  heldBack.clear();
  resetSourceBreakers();
}
