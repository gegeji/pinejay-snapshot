import { getDb } from '../../shared/db/connection.js';
import { weatherHost } from './host.js';

export type WeatherSourceKey =
  | { source: 'china-weather-primary' | 'china-weather-fallback'; locationId?: null }
  | { source: 'official' | 'qweather-backup'; locationId: number };

export type WeatherJobKey =
  | { job: 'process-monitor'; agentGroupId: string; subscriptionId?: null }
  | { job: 'render-current-map'; agentGroupId: string; subscriptionId: number };

interface HealthRow {
  id: number;
  failures: number;
  failed_since: string | null;
  last_success_at: string | null;
  alerted: number;
}

type DegradedSeverity = (failedSince: string) => 'warn' | 'info';

function lastDegradedSeverity(label: string): 'warn' | 'info' {
  const row = getDb()
    .prepare(
      `SELECT severity FROM runtime_events
        WHERE kind = 'weather.source-degraded' AND json_extract(detail_json, '$.source') = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(label) as { severity: string } | undefined;
  return row?.severity === 'info' ? 'info' : 'warn';
}

function recordHealth(
  table: 'weather_source_health' | 'weather_job_health',
  find: () => HealthRow | undefined,
  insert: () => void,
  label: string,
  operation: string,
  error: unknown | null,
  now: string,
  degradedSeverity: DegradedSeverity = () => 'warn',
): void {
  const db = getDb();
  db.transaction(() => {
    let before = find();
    if (!before) {
      insert();
      before = find()!;
    }
    if (error === null) {
      db.prepare(`UPDATE ${table} SET failures=0, failed_since=NULL, alerted=0, last_success_at=? WHERE id=?`).run(
        now,
        before.id,
      );
      if (before.alerted)
        weatherHost().recordEvent({
          severity: lastDegradedSeverity(label),
          summary: `天气服务已恢复：${label}`,
          occurredAt: now,
          detail: {
            kind: 'weather.source-recovered',
            source: label,
            operation,
            failures: before.failures,
            failedSince: before.failed_since,
            lastSuccessAt: now,
            error: '',
          },
        });
      return;
    }
    const failures = before.failures + 1;
    const failedSince = before.failed_since ?? now;
    db.prepare(`UPDATE ${table} SET failures=?, failed_since=? WHERE id=?`).run(failures, failedSince, before.id);
    if (failures < 3 || before.alerted) return;
    const severity = degradedSeverity(failedSince);
    weatherHost().recordEvent({
      severity,
      summary:
        severity === 'info'
          ? `天气服务连续失败 ${failures} 次，备用源正常：${label}`
          : `天气服务连续失败 ${failures} 次：${label}`,
      occurredAt: now,
      detail: {
        kind: 'weather.source-degraded',
        source: label,
        operation,
        failures,
        failedSince,
        lastSuccessAt: before.last_success_at,
        error: error instanceof Error ? error.message : String(error),
      },
    });
    db.prepare(`UPDATE ${table} SET alerted=1 WHERE id=?`).run(before.id);
  }).immediate();
}

function sourceLabel(key: WeatherSourceKey): string {
  if (key.locationId === null || key.locationId === undefined) return key.source;
  const location = getDb()
    .prepare('SELECT provider, source_location_id FROM weather_source_locations WHERE id = ?')
    .get(key.locationId) as { provider: string; source_location_id: string } | undefined;
  return location
    ? `${key.source} ${location.provider}/${location.source_location_id}`
    : `${key.source} #${key.locationId}`;
}

function jobLabel(key: WeatherJobKey): string {
  if (key.subscriptionId === null || key.subscriptionId === undefined) return `${key.job} ${key.agentGroupId}`;
  const subscription = getDb()
    .prepare('SELECT name FROM weather_subscriptions WHERE id = ?')
    .get(key.subscriptionId) as { name: string } | undefined;
  return `${key.job} ${key.agentGroupId}/${subscription?.name ?? `#${key.subscriptionId}`}`;
}

function primaryDegradedSeverity(failedSince: string): 'warn' | 'info' {
  const fallback = getDb()
    .prepare(
      `SELECT failures, last_success_at FROM weather_source_health
        WHERE source = 'china-weather-fallback' AND location_id IS NULL`,
    )
    .get() as Pick<HealthRow, 'failures' | 'last_success_at'> | undefined;
  return fallback &&
    fallback.failures === 0 &&
    fallback.last_success_at !== null &&
    fallback.last_success_at > failedSince
    ? 'info'
    : 'warn';
}

export function recordWeatherSourceResult(
  key: WeatherSourceKey,
  operation: string,
  error: unknown | null,
  now = new Date().toISOString(),
): void {
  const db = getDb();
  const locationId = key.locationId ?? null;
  recordHealth(
    'weather_source_health',
    () =>
      db
        .prepare('SELECT * FROM weather_source_health WHERE source = ? AND IFNULL(location_id, 0) = IFNULL(?, 0)')
        .get(key.source, locationId) as HealthRow | undefined,
    () =>
      db.prepare('INSERT INTO weather_source_health (source, location_id) VALUES (?, ?)').run(key.source, locationId),
    sourceLabel(key),
    operation,
    error,
    now,
    key.source === 'china-weather-primary' ? primaryDegradedSeverity : undefined,
  );
}

export function recordWeatherJobResult(
  key: WeatherJobKey,
  operation: string,
  error: unknown | null,
  now = new Date().toISOString(),
): void {
  const db = getDb();
  const subscriptionId = key.subscriptionId ?? null;
  recordHealth(
    'weather_job_health',
    () =>
      db
        .prepare(
          `SELECT * FROM weather_job_health
            WHERE job = ? AND agent_group_id = ? AND IFNULL(subscription_id, 0) = IFNULL(?, 0)`,
        )
        .get(key.job, key.agentGroupId, subscriptionId) as HealthRow | undefined,
    () =>
      db
        .prepare('INSERT INTO weather_job_health (job, agent_group_id, subscription_id) VALUES (?, ?, ?)')
        .run(key.job, key.agentGroupId, subscriptionId),
    jobLabel(key),
    operation,
    error,
    now,
  );
}

export function recordDigestReadResult(
  placeName: string,
  part: string,
  error: string | null,
  now = new Date().toISOString(),
): void {
  const last = getDb()
    .prepare(
      `SELECT kind FROM runtime_events
        WHERE kind IN ('weather.digest-data-missing', 'weather.digest-data-recovered')
          AND json_extract(detail_json, '$.place') = ? AND json_extract(detail_json, '$.part') = ?
        ORDER BY rowid DESC LIMIT 1`,
    )
    .get(placeName, part) as { kind: string } | undefined;
  const open = last?.kind === 'weather.digest-data-missing';
  if (error === null) {
    if (open)
      weatherHost().recordEvent({
        severity: 'warn',
        summary: `早报数据已取到：${placeName} ${part}`,
        occurredAt: now,
        detail: { kind: 'weather.digest-data-recovered', place: placeName, part, error: '' },
      });
    return;
  }
  if (open) return;
  weatherHost().recordEvent({
    severity: 'warn',
    summary: `早报数据重试后仍未取到：${placeName} ${part}`,
    occurredAt: now,
    detail: { kind: 'weather.digest-data-missing', place: placeName, part, error },
  });
}
