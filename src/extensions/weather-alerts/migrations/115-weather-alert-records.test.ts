import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../map-geography.js', async (original) => ({
  ...(await original<typeof import('../map-geography.js')>()),
  getWeatherNeighborhood: vi.fn(async () => {
    throw new Error('No geography fixture in this migration test');
  }),
}));

import { closeDb, initTestDb } from '../../../shared/db/connection.js';
import { migrations } from '../../../shared/db/migrations/index.js';
import { recordRuntimeEvent } from '../../../shared/db/runtime-events.js';
import { createHostCapabilities } from '../../../shared/extension-host/host-capabilities.js';
import { bindWeatherHost } from '../host.js';
import { getWeatherAlertMonitor, readConfirmedAlerts, readWeatherAlertAreaState } from '../store.js';
import { diffWeatherAlerts, transitionTaskId } from '../transitions.js';
import type { NormalizedWeatherAlert, WeatherAlertTransition } from '../types.js';
import { runWeatherAlertTick } from '../worker.js';
import { migration115MoveWeatherAlertsToSubscriptionTables } from './115-weather-alert-records.js';
import { hostInstall } from '../../../shared/extension-host/host-install.js';
import { weatherInstall } from '../host-context.js';

weatherInstall.set(hostInstall);

const NOW = '2026-10-01T08:55:37.354Z';
const GROUP = 'qa_generic_weather_alert';
const GAOMING = '广东省佛山市高明区';
const NANSHA = '广东省广州市南沙区';
const PINGSHAN = '广东省深圳市坪山区';
const NEARBY = '{"nearbyRadiusKm":35}';

function oldDatabase(): Database.Database {
  const db = initTestDb();
  for (const migration of migrations) {
    if (migration.name === migration115MoveWeatherAlertsToSubscriptionTables.name) break;
    db.transaction(() => migration.up(db))();
  }
  db.prepare(`INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, NULL, ?)`).run(
    GROUP,
    'Weather',
    GROUP,
    NOW,
  );
  db.prepare(
    `INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES ('g2', 'g2', 'g2', NULL, ?)`,
  ).run(NOW);
  const insertSession = db.prepare(
    `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status,
                           last_active, created_at)
     VALUES (?, ?, NULL, NULL, NULL, 'active', 'stopped', NULL, ?)`,
  );
  insertSession.run('sess-1', GROUP, NOW);
  insertSession.run('sess-2', 'g2', NOW);
  return db;
}

function insertMonitor(db: Database.Database, group: string, values: Record<string, unknown> = {}): void {
  db.prepare(
    `INSERT INTO weather_alert_monitors
       (agent_group_id, session_id, channel_type, platform_id, thread_id, notify_user_id, enabled,
        poll_interval_minutes, daily_hour_local, outage_after_minutes, last_success_at, failure_started_at,
        outage_notified_at, last_daily_date, created_at, updated_at, health_hour_local, last_health_date)
     VALUES (@group, @session, 'telegram', 'telegram:-100', 'telegram:-100:8383', @notify, 1, 15, 8, 20,
             @lastSuccess, @failureStarted, @outageNotified, @lastDaily, @created, @updated, 20, '2026-09-13')`,
  ).run({
    group,
    session: 'sess-1',
    notify: 'telegram:1000000001',
    lastSuccess: NOW,
    failureStarted: null,
    outageNotified: null,
    lastDaily: '2026-10-01',
    created: '2026-08-26T04:16:31.000Z',
    updated: NOW,
    ...values,
  });
}

function insertArea(
  db: Database.Database,
  group: string,
  name: string,
  station: string,
  latitude: number | null,
  longitude: number | null,
  config = '{}',
): void {
  db.prepare(
    `INSERT INTO weather_alert_areas
       (agent_group_id, area_name, source_location_id, created_at, provider, latitude, longitude, time_zone,
        provider_config_json)
     VALUES (?, ?, ?, ?, 'china-weather', ?, ?, 'Asia/Shanghai', ?)`,
  ).run(group, name, station, '2026-08-26T04:16:31.829Z', latitude, longitude, config);
}

function insertSet(
  db: Database.Database,
  table: string,
  group: string,
  name: string,
  json: string,
  observed = NOW,
): void {
  db.prepare(
    `INSERT INTO ${table} (agent_group_id, area_name, alerts_json, fingerprint, observed_at) VALUES (?, ?, ?, 'old', ?)`,
  ).run(group, name, json, observed);
}

function chinaAlert(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    areaName: GAOMING,
    file: '101280804-20261001162200-9302.html',
    identifier: '44060841600000_20261001162318',
    reference: '44060841600000_20261001162318',
    headline: '佛山市高明区气象台发布雷雨大风黄色预警信号',
    latitude: 22.89,
    longitude: 112.88,
    type: '雷雨大风',
    level: '黄色',
    issuedAt: '2026-10-01 16:22:00',
    expiresAt: '2026-10-02 16:22:00',
    content: '高明区气象台发布雷雨大风黄色预警信号。',
    detailAvailable: true,
    sourceUrl: 'https://www.weather.com.cn/alarm/newalarmcontent.shtml?file=101280804-20261001162200-9302.html',
    ...overrides,
  };
}

function bindHost(): void {
  bindWeatherHost({
    ...createHostCapabilities(),
    recordEvent: (event) => {
      recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]);
    },
  });
}

afterEach(() => closeDb());

describe('weather alert records migration', () => {
  it('carries every confirmed set over exactly, with its presence, monitor state and health', () => {
    const db = oldDatabase();
    insertMonitor(db, GROUP);
    insertMonitor(db, 'g2', { session: 'sess-2', notify: null, lastDaily: null });
    insertArea(db, GROUP, GAOMING, '101280804', 25.1, 121.1, NEARBY);
    insertArea(db, GROUP, NANSHA, '101280112', 25.2, 121.2, NEARBY);
    insertArea(db, GROUP, PINGSHAN, '101280609', 25.3, 121.3, NEARBY);
    insertArea(db, 'g2', NANSHA, '101280112', 25.2, 121.2, NEARBY);
    insertArea(db, 'g2', '坏数据', '101280113', null, null);

    const gaoming = [
      { ...chinaAlert({}), coverage: 'local', distanceKm: null },
      {
        ...chinaAlert({
          areaName: '广东省佛山市南海区',
          file: '101280803-20261001163300-0202.html',
          identifier: '44060541600000_20261001163300',
          type: '暴雨',
        }),
        coverage: 'nearby',
        distanceKm: 30.4,
        notificationSent: false,
      },
    ];
    const nansha = [
      {
        ...chinaAlert({
          areaName: '广东省广州市番禺区',
          file: 'panyu.html',
          identifier: 'panyu-1',
          level: '橙色',
        }),
        coverage: 'nearby',
        distanceKm: 22.2,
        notificationSent: true,
      },
      chinaAlert({ areaName: NANSHA, file: 'legacy.html', identifier: 'legacy-1' }),
    ];
    const backup = [
      {
        sourceProvider: 'qweather',
        areaName: GAOMING,
        file: 'qweather:1',
        identifier: 'qweather:1',
        reference: 'qweather:1',
        headline: '佛山市高明区气象台发布暴雨蓝色预警信号',
        type: '暴雨',
        level: '蓝色',
        issuedAt: '2026-09-30T15:00:00+08:00',
        expiresAt: '2026-10-01T15:00:00+08:00',
        content: '暴雨',
        detailAvailable: true,
        sourceUrl: 'https://www.qweather.com/',
        coverage: 'local',
        distanceKm: null,
        latitude: 25.1,
        longitude: 121.1,
      },
    ];
    insertSet(db, 'weather_alert_area_state', GROUP, GAOMING, JSON.stringify(gaoming));
    insertSet(db, 'weather_alert_area_state', GROUP, NANSHA, JSON.stringify(nansha));
    insertSet(db, 'weather_alert_area_state', GROUP, PINGSHAN, '[]');
    insertSet(db, 'weather_alert_area_state', 'g2', '坏数据', '{not json');
    insertSet(db, 'weather_backup_area_state', GROUP, GAOMING, JSON.stringify(backup), '2026-09-30T15:12:05.989Z');
    insertSet(db, 'weather_backup_area_state', GROUP, NANSHA, '[]', '2026-09-30T15:12:05.989Z');

    const key = (station: string, lat: number, lon: number) => ['china-weather', station, lat, lon, NEARBY].join('\0');
    const health = db.prepare(
      `INSERT INTO weather_source_health (source, failures, failed_since, last_success_at, alerted) VALUES (?, ?, ?, ?, ?)`,
    );
    health.run('china-weather-primary', 1, '2026-10-01T08:55:42.357Z', '2026-10-01T08:52:36.727Z', 0);
    health.run(`qweather:${key('101280804', 25.1, 121.1)}`, 3, '2026-09-30T15:00:00Z', null, 1);
    health.run(`map:${NANSHA}`, 0, null, '2026-09-28T11:12:52.371Z', 0);
    health.run(`processing:${GROUP}`, 0, null, NOW, 0);
    health.run('something-else', 5, null, null, 1);

    db.transaction(() => migration115MoveWeatherAlertsToSubscriptionTables.up(db))();

    const id = (group: string, name: string) =>
      (
        db.prepare('SELECT id FROM weather_subscriptions WHERE agent_group_id = ? AND name = ?').get(group, name) as {
          id: number;
        }
      ).id;
    expect(JSON.stringify(readConfirmedAlerts(id(GROUP, GAOMING), 'primary')?.alerts)).toBe(JSON.stringify(gaoming));
    expect(JSON.stringify(readConfirmedAlerts(id(GROUP, NANSHA), 'primary')?.alerts)).toBe(JSON.stringify(nansha));
    expect(readConfirmedAlerts(id(GROUP, PINGSHAN), 'primary')).toEqual({ alerts: [], observedAt: NOW });
    expect(JSON.stringify(readConfirmedAlerts(id(GROUP, GAOMING), 'backup')?.alerts)).toBe(JSON.stringify(backup));
    expect(readConfirmedAlerts(id(GROUP, GAOMING), 'backup')?.observedAt).toBe('2026-09-30T15:12:05.989Z');
    expect(readConfirmedAlerts(id(GROUP, NANSHA), 'backup')?.alerts).toEqual([]);
    expect(readConfirmedAlerts(id(GROUP, PINGSHAN), 'backup')).toBeNull();
    expect(readConfirmedAlerts(id('g2', NANSHA), 'primary')).toBeNull();
    expect(readConfirmedAlerts(id('g2', '坏数据'), 'primary')).toBeNull();

    expect(
      db
        .prepare(
          `SELECT source, source_key, issued_at, ends_at, expires_at FROM weather_alerts ORDER BY source, source_key`,
        )
        .all(),
    ).toEqual([
      {
        source: 'china-weather',
        source_key: '44060541600000_20261001163300',
        issued_at: '2026-10-01 16:22:00',
        ends_at: '2026-10-02 16:22:00',
        expires_at: null,
      },
      expect.objectContaining({ source: 'china-weather', source_key: '44060841600000_20261001162318' }),
      expect.objectContaining({ source: 'china-weather', source_key: 'legacy-1' }),
      expect.objectContaining({ source: 'china-weather', source_key: 'panyu-1' }),
      {
        source: 'qweather',
        source_key: 'qweather:1',
        issued_at: '2026-09-30T15:00:00+08:00',
        ends_at: null,
        expires_at: '2026-10-01T15:00:00+08:00',
      },
    ]);
    expect(
      db
        .prepare(
          `SELECT coverage, distance_km, follow_to_clearance FROM weather_subscription_alerts
            WHERE subscription_id = ? AND feed = 'primary' ORDER BY ordinal`,
        )
        .all(id(GROUP, NANSHA)),
    ).toEqual([
      { coverage: 'nearby', distance_km: 22.2, follow_to_clearance: 1 },
      { coverage: null, distance_km: null, follow_to_clearance: null },
    ]);

    expect(getWeatherAlertMonitor(GROUP)).toMatchObject({
      session_id: 'sess-1',
      notify_user_id: 'telegram:1000000001',
      daily_hour_local: 8,
      outage_after_minutes: 20,
      last_success_at: NOW,
      failure_started_at: null,
      outage_notified_at: null,
      last_daily_date: '2026-10-01',
    });
    const monitor = getWeatherAlertMonitor(GROUP)!;
    for (const dropped of ['channel_type', 'platform_id', 'thread_id', 'poll_interval_minutes', 'last_health_date'])
      expect(monitor).not.toHaveProperty(dropped);
    expect(monitor.areas.map((area) => area.area_name)).toEqual([GAOMING, NANSHA, PINGSHAN]);
    expect(monitor.areas[1].location_id).toBe(
      getWeatherAlertMonitor('g2')!.areas.find((area) => area.area_name === NANSHA)!.location_id,
    );
    expect(getWeatherAlertMonitor('g2')).toMatchObject({
      session_id: 'sess-2',
      notify_user_id: null,
      last_daily_date: null,
    });

    expect(
      db.prepare(`SELECT source, location_id, failures, alerted FROM weather_source_health ORDER BY id`).all(),
    ).toEqual([
      { source: 'china-weather-primary', location_id: null, failures: 1, alerted: 0 },
      { source: 'qweather-backup', location_id: monitor.areas[0].location_id, failures: 3, alerted: 1 },
    ]);
    expect(db.prepare(`SELECT job, agent_group_id, subscription_id FROM weather_job_health ORDER BY id`).all()).toEqual(
      expect.arrayContaining([
        { job: 'render-current-map', agent_group_id: GROUP, subscription_id: id(GROUP, NANSHA) },
        { job: 'render-current-map', agent_group_id: 'g2', subscription_id: id('g2', NANSHA) },
        { job: 'process-monitor', agent_group_id: GROUP, subscription_id: null },
      ]),
    );
    expect(db.prepare(`SELECT COUNT(*) AS n FROM weather_job_health`).get()).toEqual({ n: 3 });
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(
      (row) => row.name,
    );
    for (const old of [
      'weather_alert_monitors',
      'weather_alert_areas',
      'weather_alert_area_state',
      'weather_backup_area_state',
    ])
      expect(tables).not.toContain(old);
    expect(
      (db.prepare(`SELECT source FROM weather_source_health`).all() as { source: string }[]).some((row) =>
        row.source.includes('\0'),
      ),
    ).toBe(false);
  });

  it('pushes nothing for unchanged sources after migration, and the same message for a change', async () => {
    const db = oldDatabase();
    insertMonitor(db, GROUP, { lastDaily: '2026-10-01' });
    insertArea(db, GROUP, NANSHA, '101280112', null, null);
    const item = {
      areaName: NANSHA,
      file: 'nansha.html',
      identifier: 'nansha-1',
      reference: 'nansha-1',
      headline: '南沙区发布雷雨大风黄色预警信号',
    };
    const enriched: NormalizedWeatherAlert = {
      ...item,
      type: '雷雨大风',
      level: '黄色',
      issuedAt: '2026-10-01 16:00:00',
      expiresAt: null,
      content: '局部伴强降水和8级短时大风',
      detailAvailable: true,
      sourceUrl: 'https://example.test/nansha',
    };
    const confirmed = [{ ...enriched, coverage: 'local', distanceKm: null }];
    insertSet(db, 'weather_alert_area_state', GROUP, NANSHA, JSON.stringify(confirmed), '2026-10-01T08:00:00.000Z');
    db.transaction(() => migration115MoveWeatherAlertsToSubscriptionTables.up(db))();
    bindHost();

    const enqueued: Array<{ id: string; transitions: WeatherAlertTransition[] }> = [];
    const tick = (at: string, alert: NormalizedWeatherAlert) =>
      runWeatherAlertTick({
        now: () => new Date(at),
        fetchAlertList: async () => [item],
        enrichAlert: async () => alert,
        enqueueAlertSummary: (monitor, transitions) => {
          const id = transitionTaskId(monitor.agent_group_id, transitions);
          enqueued.push({ id, transitions: [...transitions] });
          return { taskId: id, inserted: true };
        },
      });

    await tick('2026-10-01T09:00:00.000Z', enriched);
    expect(enqueued).toEqual([]);

    const upgraded = { ...enriched, level: '橙色' };
    await tick('2026-10-01T09:15:00.000Z', upgraded);
    expect(enqueued).toHaveLength(1);
    const oldPath = diffWeatherAlerts(
      NANSHA,
      confirmed as NormalizedWeatherAlert[],
      [{ ...upgraded, coverage: 'local', distanceKm: null }],
      '2026-10-01T09:15:00.000Z',
    );
    expect(enqueued[0].id).toBe(transitionTaskId(GROUP, oldPath));
    expect(enqueued[0].transitions).toEqual(oldPath);

    await tick('2026-10-01T09:30:00.000Z', upgraded);
    await runWeatherAlertTick({
      now: () => new Date('2026-10-01T09:45:00.000Z'),
      fetchAlertList: async () => [],
      enqueueAlertSummary: (monitor, transitions) => {
        const id = transitionTaskId(monitor.agent_group_id, transitions);
        enqueued.push({ id, transitions: [...transitions] });
        return { taskId: id, inserted: true };
      },
    });
    expect(
      db
        .prepare(
          `SELECT a.first_seen_at,
                  MIN(n.queued_at) FILTER (WHERE n.change <> 'cleared') AS first_notified_at,
                  sa.ended_at, sa.end_reason,
                  MIN(n.queued_at) FILTER (WHERE n.change = 'cleared') AS cleared_notified_at
             FROM weather_alerts a
             JOIN weather_subscription_alerts sa ON sa.alert_id = a.id
             LEFT JOIN weather_alert_notifications n
               ON n.alert_id = a.id AND n.subscription_id = sa.subscription_id AND n.feed = sa.feed
            WHERE a.source = 'china-weather' AND a.source_key = 'nansha-1'
            GROUP BY sa.subscription_id, sa.feed`,
        )
        .get(),
    ).toEqual({
      first_seen_at: '2026-10-01T08:00:00.000Z',
      first_notified_at: '2026-10-01T09:15:00.000Z',
      ended_at: '2026-10-01T09:45:00.000Z',
      end_reason: 'cleared',
      cleared_notified_at: '2026-10-01T09:45:00.000Z',
    });
    expect(readWeatherAlertAreaState(GROUP, NANSHA)?.alerts).toEqual([]);
  });
});
