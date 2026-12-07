import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { recordDigestReadResult, recordWeatherSourceResult } from './health.js';
import { reserveQWeatherRequest } from './qweather-budget.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { bindWeatherHost } from './host.js';
import { evaluateOpsAlerts, type OpsAlertEventRow } from '../ops-alerts/evaluate.js';
import { opsAlertsHost } from '../ops-alerts/host-context.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { installRegisteredEventKinds } from '../../core/runtime-board/recovery-registry.js';
import { weatherHostExtension } from './extension.js';
import { WEATHER_EVENT_KINDS } from './event-kinds.js';
import { queryRuntimeBoardIssues } from '../../core/runtime-board/query-issues.js';

installRegisteredEventKinds(WEATHER_EVENT_KINDS.map((kind) => ({ extensionId: weatherHostExtension.id, kind })));

opsAlertsHost.set(hostInstall);

function bindTestWeatherHost(): void {
  bindWeatherHost({
    ...createHostCapabilities(),
    recordEvent: (event) => {
      recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]);
    },
  });
}

beforeEach(() => {
  runMigrations(initTestDb());
  bindTestWeatherHost();
});
afterEach(() => closeDb());
const now = new Date('2026-09-19T02:00:00Z');
const budget = { account: 'test-account', month: '2026-09', initialUsage: 0 };
function events() {
  return getDb()
    .prepare("SELECT kind,severity,detail_json FROM runtime_events WHERE kind LIKE 'weather.%' ORDER BY rowid")
    .all() as Array<{ kind: string; severity: string; detail_json: string }>;
}

function pushedText(): string | null {
  const rows = getDb()
    .prepare(
      `SELECT id, kind, severity, occurred_at, agent_group_id, summary, detail_json FROM runtime_events
        WHERE severity IN ('warn', 'error', 'critical') ORDER BY occurred_at`,
    )
    .all() as OpsAlertEventRow[];
  return evaluateOpsAlerts(rows, { watermark: '2026-09-19T00:00:00.000Z', suppressedUntil: {} }, now).text;
}

function listRound(minute: number, primary: Error | null, fallback: Error | null): void {
  const at = (second: number) => new Date(Date.UTC(2026, 8, 19, 1, minute, second)).toISOString();
  recordWeatherSourceResult({ source: 'china-weather-primary' }, 'warning list', primary, at(0));
  if (primary) recordWeatherSourceResult({ source: 'china-weather-fallback' }, 'warning list', fallback, at(1));
}

describe('weather source health', () => {
  it('keeps a failed primary on the board without a push while the fallback serves the list, and recovers it at the same level', () => {
    for (let i = 0; i < 4; i++) listRound(i, new Error('HTTP 502'), null);
    expect(events().map((x) => [x.kind, x.severity])).toEqual([['weather.source-degraded', 'info']]);
    expect(JSON.parse(events()[0].detail_json)).toMatchObject({
      source: 'china-weather-primary',
      failures: 3,
      error: 'HTTP 502',
    });
    expect(pushedText()).toBeNull();
    listRound(4, null, null);
    listRound(5, null, null);
    expect(events().map((x) => [x.kind, x.severity])).toEqual([
      ['weather.source-degraded', 'info'],
      ['weather.source-recovered', 'info'],
    ]);
    expect(pushedText()).toBeNull();
  });
  it('pushes the primary degradation once when the fallback fails too, and not its recovery', () => {
    for (let i = 0; i < 2; i++) listRound(i, new Error('HTTP 502'), new Error('timeout'));
    for (let i = 2; i < 5; i++) listRound(i, new Error('HTTP 502'), new Error('timeout'));
    const degraded = events().filter((x) => x.kind === 'weather.source-degraded');
    expect(degraded.map((x) => [JSON.parse(x.detail_json).source, x.severity])).toEqual([
      ['china-weather-primary', 'warn'],
      ['china-weather-fallback', 'warn'],
    ]);
    const before = pushedText();
    expect(before?.match(/天气数据来源出了问题/g)).toHaveLength(1);
    listRound(5, null, null);
    expect(events().at(-1)).toMatchObject({ kind: 'weather.source-recovered', severity: 'warn' });
    expect(pushedText()).toBe(before);
  });
  it('treats a fallback success from before the primary outage as unhealthy', () => {
    recordWeatherSourceResult({ source: 'china-weather-fallback' }, 'warning list', null, '2026-09-18T00:00:00.000Z');
    for (let i = 0; i < 3; i++)
      recordWeatherSourceResult(
        { source: 'china-weather-primary' },
        'warning list',
        new Error('HTTP 502'),
        new Date(Date.UTC(2026, 8, 19, 1, i)).toISOString(),
      );
    expect(events().map((x) => [x.kind, x.severity])).toEqual([['weather.source-degraded', 'warn']]);
  });
  it('keeps other sources at warn even when the fallback is healthy', () => {
    getDb()
      .prepare(
        `INSERT INTO weather_source_locations (id, provider, source_location_id, created_at)
         VALUES (1, 'test-provider', 'test-area', '2026-09-01T00:00:00.000Z')`,
      )
      .run();
    listRound(0, new Error('HTTP 502'), null);
    for (let i = 0; i < 3; i++)
      recordWeatherSourceResult(
        { source: 'official', locationId: 1 },
        'warnings',
        new Error('HTTP 503'),
        new Date(Date.UTC(2026, 8, 19, 1, 10 + i)).toISOString(),
      );
    expect(events().map((x) => [x.kind, x.severity])).toEqual([['weather.source-degraded', 'warn']]);
  });
  it('does not alert on isolated failures separated by success', () => {
    for (let i = 0; i < 4; i++) {
      recordWeatherSourceResult({ source: 'china-weather-primary' }, 'warning list', new Error('timeout'));
      recordWeatherSourceResult({ source: 'china-weather-primary' }, 'warning list', null);
    }
    expect(events()).toEqual([]);
  });
});

describe('QWeather budget', () => {
  it('opens the next calendar month without carrying the initial usage baseline forward', () => {
    reserveQWeatherRequest({ ...budget, initialUsage: 44999 }, 'daily', now);
    reserveQWeatherRequest({ ...budget, initialUsage: 44999 }, 'daily', new Date('2026-10-02T00:00:00Z'));
    expect(getDb().prepare("SELECT used FROM weather_request_budgets WHERE month='2026-10'").get()).toEqual({
      used: 1,
    });
  });
  it('bounds a one-day retry burst and reports it once', () => {
    getDb()
      .prepare('INSERT INTO weather_request_daily(account,day,used) VALUES (?,?,?)')
      .run(budget.account, '2026-09-19', 1000);
    expect(() => reserveQWeatherRequest(budget, 'daily', now)).toThrow('exhausted');
    expect(() => reserveQWeatherRequest(budget, 'daily', now)).toThrow('exhausted');
    expect(events()).toHaveLength(1);
    reserveQWeatherRequest(budget, 'daily', new Date('2026-09-20T00:00:00Z'));
  });
  it('warns at 40000 and rejects before request 45001, preserving stop evidence', () => {
    reserveQWeatherRequest({ ...budget, initialUsage: 39999 }, 'warnings', now);
    expect(events().map((x) => x.kind)).toEqual(['weather.budget-warning']);
    reserveQWeatherRequest({ ...budget, initialUsage: 44999 }, 'daily', now);
    expect(() => reserveQWeatherRequest(budget, 'warnings', now)).toThrow('exhausted');
    expect(() => reserveQWeatherRequest(budget, 'warnings', now)).toThrow('exhausted');
    expect(events().map((x) => x.kind)).toEqual(['weather.budget-warning', 'weather.budget-exhausted']);
    expect(getDb().prepare('SELECT used FROM weather_request_budgets').get()).toEqual({ used: 45000 });
  });
  it('cannot reset an existing month by lowering configuration or recreate exhausted budget', () => {
    reserveQWeatherRequest({ ...budget, initialUsage: 44999 }, 'warnings', now);
    expect(() => reserveQWeatherRequest({ ...budget }, 'daily', now)).toThrow('exhausted');
    expect(() => reserveQWeatherRequest({ ...budget, month: '2026-10' }, 'daily', now)).toThrow('baseline');
    expect(() => reserveQWeatherRequest({ ...budget, initialUsage: -1 }, 'daily', now)).toThrow('baseline');
  });
});

describe('morning digest reads', () => {
  it('records one live board issue for a part still missing, never pushes it, and records its recovery', () => {
    recordDigestReadResult('坪山区', 'rain', null, '2026-09-19T00:10:00.000Z');
    expect(events()).toEqual([]);
    recordDigestReadResult('坪山区', 'rain', 'The operation was aborted due to timeout', '2026-09-19T00:10:00.000Z');
    recordDigestReadResult('坪山区', 'rain', 'The operation was aborted due to timeout', '2026-09-20T00:10:00.000Z');
    recordDigestReadResult('坪山区', 'air', null, '2026-09-20T00:10:00.000Z');
    recordDigestReadResult('东涌镇', 'rain', null, '2026-09-20T00:10:00.000Z');
    expect(events().map((e) => [e.kind, e.severity, JSON.parse(e.detail_json)])).toEqual([
      [
        'weather.digest-data-missing',
        'warn',
        {
          kind: 'weather.digest-data-missing',
          place: '坪山区',
          part: 'rain',
          error: 'The operation was aborted due to timeout',
        },
      ],
    ]);
    const boardState = (at: string) =>
      queryRuntimeBoardIssues(new URLSearchParams('states=firing,resolved,routine'), { nowMs: Date.parse(at) })
        .issues.filter((issue) => issue.occurrences[0]?.kind.startsWith('weather.digest-data'))
        .map((issue) => [issue.occurrences[0].kind, issue.state]);
    expect(boardState('2026-09-20T01:00:00.000Z')).toEqual([['weather.digest-data-missing', 'firing']]);
    expect(pushedText()).toBeNull();
    recordDigestReadResult('坪山区', 'rain', null, '2026-09-21T00:10:00.000Z');
    expect(events().map((e) => [e.kind, e.severity])).toEqual([
      ['weather.digest-data-missing', 'warn'],
      ['weather.digest-data-recovered', 'warn'],
    ]);
    expect(boardState('2026-09-21T01:00:00.000Z').map(([, state]) => state)).not.toContain('firing');
    expect(pushedText()).toBeNull();
  });
});
