import { getDb } from '../../shared/db/connection.js';
import { log } from '../../shared/log.js';
import { weatherHost } from './host.js';

export const FORECAST_SOURCES = ['open-meteo-forecast', 'qweather-hourly', 'open-meteo-air', 'qweather-daily'] as const;
export type ForecastSource = (typeof FORECAST_SOURCES)[number];

const FAILURES_TO_DEGRADE = 3;

interface Ledger {
  failures: number;
  failedSince: string | null;
  lastSuccessAt: string | null;
  unserved: number;
  open: boolean | null;
  openSeverity: 'info' | 'warn' | null;
}

const ledgers = new Map<ForecastSource, Ledger>();

function ledgerOf(source: ForecastSource): Ledger {
  let ledger = ledgers.get(source);
  if (!ledger)
    ledgers.set(
      source,
      (ledger = { failures: 0, unserved: 0, failedSince: null, lastSuccessAt: null, open: null, openSeverity: null }),
    );
  return ledger;
}

function lastEvent(source: ForecastSource): { kind: string; severity: string } | undefined {
  return getDb()
    .prepare(
      `SELECT kind, severity FROM runtime_events
        WHERE kind IN ('weather.source-degraded', 'weather.source-recovered')
          AND json_extract(detail_json, '$.source') = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(source) as { kind: string; severity: string } | undefined;
}

function record(source: ForecastSource, error: unknown | null, backupServed: boolean, now: string): void {
  const ledger = ledgerOf(source);
  if (error === null) {
    const failures = ledger.failures;
    ledger.failures = 0;
    ledger.unserved = 0;
    ledger.failedSince = null;
    ledger.lastSuccessAt = now;
    if (ledger.open === false && failures < FAILURES_TO_DEGRADE) return;
    const last = lastEvent(source);
    if (last?.kind !== 'weather.source-degraded') {
      ledger.open = false;
      ledger.openSeverity = null;
      return;
    }
    weatherHost().recordEvent({
      severity: last.severity === 'info' ? 'info' : 'warn',
      summary: `天气服务已恢复：${source}`,
      occurredAt: now,
      detail: {
        kind: 'weather.source-recovered',
        source,
        operation: 'forecast read',
        failures,
        failedSince: null,
        lastSuccessAt: now,
        error: '',
      },
    });
    ledger.open = false;
    ledger.openSeverity = null;
    return;
  }
  ledger.failures += 1;
  ledger.unserved = backupServed ? 0 : ledger.unserved + 1;
  ledger.failedSince ??= now;
  if (ledger.failures < FAILURES_TO_DEGRADE) return;
  if (ledger.open === null) {
    const last = lastEvent(source);
    ledger.open = last?.kind === 'weather.source-degraded';
    ledger.openSeverity = ledger.open ? (last?.severity === 'info' ? 'info' : 'warn') : null;
  }
  if (ledger.open && (ledger.openSeverity !== 'info' || ledger.unserved < FAILURES_TO_DEGRADE)) return;
  const severity = backupServed ? 'info' : 'warn';
  weatherHost().recordEvent({
    severity,
    summary:
      severity === 'info'
        ? `天气服务连续失败 ${ledger.failures} 次，备用源正常：${source}`
        : `天气服务连续失败 ${ledger.failures} 次：${source}`,
    occurredAt: now,
    detail: {
      kind: 'weather.source-degraded',
      source,
      operation: 'forecast read',
      failures: ledger.failures,
      failedSince: ledger.failedSince,
      lastSuccessAt: ledger.lastSuccessAt,
      error: error instanceof Error ? error.message : String(error),
    },
  });
  ledger.open = true;
  ledger.openSeverity = severity;
}

export function recordForecastSourceResult(
  source: ForecastSource,
  error: unknown | null,
  options: { backupServed?: boolean; now?: string } = {},
): void {
  try {
    record(source, error, options.backupServed ?? false, options.now ?? new Date().toISOString());
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (failure) {
    log.warn('Weather forecast source health not recorded', {
      source,
      error: failure instanceof Error ? failure.message : String(failure),
    });
  }
}

export function resetForecastSourceHealth(): void {
  ledgers.clear();
}
