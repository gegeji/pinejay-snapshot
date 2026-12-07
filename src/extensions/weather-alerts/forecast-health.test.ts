import { afterEach, beforeEach, expect, it } from 'vitest';
import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { bindWeatherHost } from './host.js';
import { recordForecastSourceResult, resetForecastSourceHealth } from './forecast-health.js';

beforeEach(() => {
  runMigrations(initTestDb());
  bindWeatherHost({
    ...createHostCapabilities(),
    recordEvent: (event) => recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]),
  });
  resetForecastSourceHealth();
});
afterEach(() => {
  closeDb();
  bindWeatherHost(null);
});

const events = () =>
  (
    getDb()
      .prepare(
        "SELECT kind, severity, detail_json FROM runtime_events WHERE kind LIKE 'weather.source-%' ORDER BY rowid",
      )
      .all() as Array<{ kind: string; severity: string; detail_json: string }>
  ).map((e) => [e.kind, e.severity, JSON.parse(e.detail_json).source]);
const at = (minute: number) => new Date(Date.UTC(2026, 10, 13, 0, minute)).toISOString();

it('opens an issue on the third failure in a row, at info while the backup serves, and closes it on success', () => {
  for (const minute of [0, 15, 30, 45])
    recordForecastSourceResult('open-meteo-forecast', new Error('timeout'), { backupServed: true, now: at(minute) });
  recordForecastSourceResult('open-meteo-forecast', null, { now: at(50) });
  expect(events()).toEqual([
    ['weather.source-degraded', 'info', 'open-meteo-forecast'],
    ['weather.source-recovered', 'info', 'open-meteo-forecast'],
  ]);
});

it('warns when no backup served, and a success in between resets the count', () => {
  recordForecastSourceResult('qweather-hourly', new Error('503'), { now: at(0) });
  recordForecastSourceResult('qweather-hourly', new Error('503'), { now: at(1) });
  recordForecastSourceResult('qweather-hourly', null, { now: at(2) });
  recordForecastSourceResult('qweather-hourly', new Error('503'), { now: at(3) });
  recordForecastSourceResult('qweather-hourly', new Error('503'), { now: at(4) });
  expect(events()).toEqual([]);
  recordForecastSourceResult('qweather-hourly', new Error('503'), { now: at(5) });
  expect(events()).toEqual([['weather.source-degraded', 'warn', 'qweather-hourly']]);
});

it('raises an issue opened at info to a warning once the backup has also failed three reads in a row', () => {
  for (const minute of [0, 1, 2])
    recordForecastSourceResult('open-meteo-forecast', new Error('timeout'), { backupServed: true, now: at(minute) });
  for (const minute of [3, 4])
    recordForecastSourceResult('open-meteo-forecast', new Error('timeout'), { now: at(minute) });
  recordForecastSourceResult('open-meteo-forecast', new Error('timeout'), { backupServed: true, now: at(5) });
  expect(events()).toEqual([['weather.source-degraded', 'info', 'open-meteo-forecast']]);
  for (const minute of [6, 7, 8, 9, 10])
    recordForecastSourceResult('open-meteo-forecast', new Error('timeout'), { now: at(minute) });
  recordForecastSourceResult('open-meteo-forecast', null, { now: at(11) });
  expect(events()).toEqual([
    ['weather.source-degraded', 'info', 'open-meteo-forecast'],
    ['weather.source-degraded', 'warn', 'open-meteo-forecast'],
    ['weather.source-recovered', 'warn', 'open-meteo-forecast'],
  ]);
});

it('raises an info issue that was open before a restart', () => {
  for (const minute of [0, 1, 2])
    recordForecastSourceResult('open-meteo-forecast', new Error('x'), { backupServed: true, now: at(minute) });
  resetForecastSourceHealth();
  for (const minute of [3, 4, 5])
    recordForecastSourceResult('open-meteo-forecast', new Error('x'), { now: at(minute) });
  expect(events().map(([, severity]) => severity)).toEqual(['info', 'warn']);
});

it('after a restart neither repeats an open issue nor loses its recovery', () => {
  for (const minute of [0, 1, 2]) recordForecastSourceResult('open-meteo-air', new Error('x'), { now: at(minute) });
  resetForecastSourceHealth();
  for (const minute of [3, 4, 5]) recordForecastSourceResult('open-meteo-air', new Error('x'), { now: at(minute) });
  expect(events()).toHaveLength(1);
  resetForecastSourceHealth();
  recordForecastSourceResult('open-meteo-air', null, { now: at(6) });
  expect(events().map(([kind]) => kind)).toEqual(['weather.source-degraded', 'weather.source-recovered']);
});

it('never fails the read it records when there is no database or Host', () => {
  closeDb();
  bindWeatherHost(null);
  for (let i = 0; i < 4; i++) expect(() => recordForecastSourceResult('qweather-daily', new Error('x'))).not.toThrow();
  expect(() => recordForecastSourceResult('qweather-daily', null)).not.toThrow();
  runMigrations(initTestDb());
});
