import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  getDb,
  initTestDb,
  runMigrations,
} from '../../shared/db/index.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { createSession } from '../../shared/db/sessions.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { bindWeatherHost } from './host.js';
import { weatherInstall } from './host-context.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import {
  addWeatherAlertArea,
  addWeatherAlertLocation,
  getWeatherAlertMonitor,
  readConfirmedAlerts,
  readWeatherAlertAreaState,
  removeWeatherAlertArea,
  upsertWeatherAlertMonitor,
  writeWeatherAlertAreaState,
} from './store.js';
import type {
  NormalizedWeatherAlert,
  OfficialAlertListItem,
  WeatherAlertAreaRow,
  WeatherAlertTransition,
} from './types.js';
import { runWeatherAlertTick, shouldNotifyTransition } from './worker.js';

weatherInstall.set(hostInstall);

vi.mock('./map-geography.js', async (original) => ({
  ...(await original<typeof import('./map-geography.js')>()),
  getWeatherNeighborhood: vi.fn(async () => {
    throw new Error('No geography fixture in this worker test');
  }),
}));

const GROUP = 'weather-agent';
const SESSION = 'weather-session';
const AREA = '广东省广州市南沙区';

function seed(): void {
  const now = '2026-08-26T00:00:00.000Z';
  createAgentGroup({ id: GROUP, name: 'Weather', folder: GROUP, created_at: now });
  createMessagingGroup({
    id: 'weather-mg',
    channel_type: 'telegram',
    platform_id: 'telegram:-1001',
    name: 'Weather',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now,
  });
  createSession({
    id: SESSION,
    agent_group_id: GROUP,
    messaging_group_id: 'weather-mg',
    thread_id: 'topic-1',
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now,
  });
  upsertWeatherAlertMonitor({ agentGroupId: GROUP, sessionId: SESSION, notifyUserId: 'telegram:123' });
  addWeatherAlertArea(GROUP, AREA, '101280112');
  getDb().prepare(`UPDATE weather_monitors SET daily_hour_local = 23 WHERE agent_group_id = ?`).run(GROUP);
}

function listItem(): OfficialAlertListItem {
  return {
    areaName: AREA,
    file: 'warning.html',
    identifier: 'warning-1',
    reference: 'warning-1',
    headline: '南沙区发布雷雨大风黄色预警信号',
  };
}

function normalized(overrides: Partial<NormalizedWeatherAlert> = {}): NormalizedWeatherAlert {
  return {
    ...listItem(),
    type: '雷雨大风',
    level: '黄色',
    issuedAt: '2026-08-26 05:52:00',
    expiresAt: null,
    content: '局部伴强降水和8级短时大风',
    detailAvailable: true,
    sourceUrl: 'https://example.test/warning',
    ...overrides,
  };
}

beforeEach(() => {
  runMigrations(initTestDb());
  bindWeatherHost({
    ...createHostCapabilities(),
    recordEvent: (event) => {
      recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]);
    },
  });
  seed();
});

function qweather(overrides: Partial<NormalizedWeatherAlert> = {}): NormalizedWeatherAlert {
  return {
    sourceProvider: 'qweather',
    areaName: AREA,
    file: 'qweather:1',
    identifier: 'qweather:1',
    reference: 'qweather:1',
    headline: '南沙区气象台发布雷雨大风黄色预警信号',
    type: '雷雨大风',
    level: '黄色',
    issuedAt: '2026-09-19T09:00:00+08:00',
    expiresAt: '2026-09-20T09:00:00+08:00',
    content: '雷雨大风',
    detailAvailable: true,
    sourceUrl: 'https://www.qweather.com/',
    coverage: 'local',
    distanceKm: null,
    ...overrides,
  };
}

function subscription(): number {
  return getWeatherAlertMonitor(GROUP)!.areas[0].subscription_id;
}

describe('shutdown during a tick', () => {
  it('leaves monitor and source state untouched and skips the backup', async () => {
    const controller = new AbortController();
    const fetchBackupWarnings = vi.fn(async () => [qweather()]);
    await runWeatherAlertTick({
      signal: controller.signal,
      now: () => new Date('2026-09-19T01:00:00Z'),
      fetchBackupWarnings,
      fetchAlertList: async () => {
        controller.abort();
        throw controller.signal.reason;
      },
    });
    expect(fetchBackupWarnings).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM weather_source_health').get()).toEqual({ n: 0 });
    expect(getWeatherAlertMonitor(GROUP)?.last_success_at ?? null).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM runtime_events').get()).toEqual({ n: 0 });
  });
});

describe('switching between the primary and QWeather backup feeds', () => {
  const down = async () => {
    throw new Error('all China sources failed');
  };

  it('does not re-announce a warning the primary already pushed when the backup takes over, and drops the backup set on recovery', async () => {
    const enqueue = vi.fn(() => ({ taskId: 'msg', inserted: true }));
    const base = { enqueueAlertSummary: enqueue, deliverOutageNotice: vi.fn(async () => undefined) };
    await runWeatherAlertTick({
      ...base,
      now: () => new Date('2026-09-19T01:00:00Z'),
      fetchAlertList: async () => [listItem()],
      enrichAlert: async () => normalized(),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);

    for (const at of ['2026-09-19T01:15:00Z', '2026-09-19T01:30:00Z'])
      await runWeatherAlertTick({
        ...base,
        now: () => new Date(at),
        fetchAlertList: down,
        fetchBackupWarnings: async () => [qweather()],
      });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(readConfirmedAlerts(subscription(), 'backup')?.alerts).toHaveLength(1);

    await runWeatherAlertTick({
      ...base,
      now: () => new Date('2026-09-19T01:45:00Z'),
      fetchAlertList: async () => [listItem()],
      enrichAlert: async () => normalized(),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(readConfirmedAlerts(subscription(), 'backup')).toBeNull();
    expect(getDb().prepare(`SELECT end_reason FROM weather_subscription_alerts WHERE feed = 'backup'`).all()).toEqual([
      { end_reason: 'source-switched' },
    ]);
  });

  it('announces a new warning seen only by the backup once, not again when the primary returns with it', async () => {
    const enqueue = vi.fn(() => ({ taskId: 'msg', inserted: true }));
    const base = { enqueueAlertSummary: enqueue, deliverOutageNotice: vi.fn(async () => undefined) };
    await runWeatherAlertTick({
      ...base,
      now: () => new Date('2026-09-19T01:00:00Z'),
      fetchAlertList: async () => [],
    });
    await runWeatherAlertTick({
      ...base,
      now: () => new Date('2026-09-19T01:15:00Z'),
      fetchAlertList: down,
      fetchBackupWarnings: async () => [qweather({ level: '橙色' })],
    });
    expect(enqueue).toHaveBeenCalledTimes(1);

    await runWeatherAlertTick({
      ...base,
      now: () => new Date('2026-09-19T01:30:00Z'),
      fetchAlertList: async () => [listItem()],
      enrichAlert: async () => normalized({ level: '橙色' }),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toHaveLength(1);
    expect(readConfirmedAlerts(subscription(), 'backup')).toBeNull();
  });

  it('resets both feeds when the registration changes source identity', () => {
    writeWeatherAlertAreaState(GROUP, AREA, [normalized()], '2026-09-19T01:00:00Z');
    writeWeatherAlertAreaState(GROUP, AREA, [qweather()], '2026-09-19T01:15:00Z', true);
    addWeatherAlertArea(GROUP, AREA, '101280113');
    expect(readWeatherAlertAreaState(GROUP, AREA)).toBeNull();
    expect(readWeatherAlertAreaState(GROUP, AREA, true)).toBeNull();
    expect(getDb().prepare(`SELECT DISTINCT end_reason FROM weather_subscription_alerts`).all()).toEqual([
      { end_reason: 'registration-changed' },
    ]);
  });
});

describe('delivery session', () => {
  it('keeps the monitor when its session is deleted and reports the check as failing until re-registration', async () => {
    getDb().prepare(`DELETE FROM sessions WHERE id = ?`).run(SESSION);
    expect(getWeatherAlertMonitor(GROUP)).toMatchObject({ session_id: null });
    expect(getWeatherAlertMonitor(GROUP)?.areas).toHaveLength(1);
    await runWeatherAlertTick({
      now: () => new Date('2026-09-19T01:00:00Z'),
      fetchAlertList: async () => [listItem()],
      enrichAlert: async () => normalized(),
    });
    expect(readWeatherAlertAreaState(GROUP, AREA)).toBeNull();
    expect(getDb().prepare(`SELECT job, failures FROM weather_job_health WHERE job = 'process-monitor'`).get()).toEqual(
      { job: 'process-monitor', failures: 1 },
    );
  });
});

afterEach(() => closeDb());

describe('Host weather worker', () => {
  it('does not announce a primary bulletin as cleared when an empty backup point snapshot is used', async () => {
    await runWeatherAlertTick({
      now: () => new Date('2026-09-19T01:00:00Z'),
      fetchAlertList: async () => [listItem()],
      enrichAlert: async () => normalized(),
      enqueueAlertSummary: () => ({ taskId: 'seed', inserted: true }),
    });
    const delivered: unknown[] = [];
    await runWeatherAlertTick({
      now: () => new Date('2026-09-19T01:15:00Z'),
      fetchAlertList: async () => {
        throw new Error('all China sources failed');
      },
      fetchBackupWarnings: async () => [],
      enqueueAlertSummary: (_monitor, transitions) => {
        delivered.push(transitions);
        return { taskId: 'bad', inserted: true };
      },
    });
    expect(delivered).toEqual([]);
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toHaveLength(1);
    expect(readWeatherAlertAreaState(GROUP, AREA, true)?.alerts).toEqual([]);
  });
  it('treats an official all-Shenzhen warning as local to registered Pingshan and preserves the issuer', async () => {
    removeWeatherAlertArea(GROUP, AREA);
    const name = '广东省深圳市坪山区';
    addWeatherAlertArea(GROUP, name, '101280609', { latitude: 22.7114, longitude: 114.3462, nearbyRadiusKm: 35 });
    const warning = normalized({
      areaName: '广东省深圳市',
      content: '深圳市气象台发布全市雷电黄色预警信号。',
      type: '雷电',
      latitude: 22.55,
      longitude: 114.09,
    });
    await runWeatherAlertTick({
      now: () => new Date('2026-09-13T00:00:00Z'),
      fetchAlertList: async () => [warning],
      enrichAlert: async () => warning,
      enqueueAlertSummary: () => ({ taskId: 'test', inserted: true }),
    });
    expect(readWeatherAlertAreaState(GROUP, name)?.alerts[0]).toMatchObject({
      areaName: '广东省深圳市',
      coverage: 'local',
    });
  });
  it('includes a named neighboring town even when the issuing point is outside the radius', async () => {
    addWeatherAlertArea(GROUP, AREA, '101280112', { latitude: 22.8, longitude: 113.5, nearbyRadiusKm: 35 });
    const warning = normalized({
      areaName: '广东省东莞市',
      content: '发布虎门镇雷雨大风黄色预警信号。',
      latitude: 23.4,
      longitude: 114.0,
    });
    const focus = { id: AREA, name: '南沙区', fullName: AREA, latitude: 22.8, longitude: 113.5, source: 'fixture' };
    const nearby = {
      id: '虎门镇',
      name: '虎门镇',
      fullName: '广东省东莞市虎门镇',
      latitude: 22.8,
      longitude: 113.6,
      source: 'fixture',
    };
    await runWeatherAlertTick({
      now: () => new Date('2026-09-13T00:00:00Z'),
      fetchAlertList: async () => [warning],
      enrichAlert: async () => warning,
      resolveNeighborhood: async () => ({ focus, places: [focus, nearby], unresolved: [] }),
      enqueueAlertSummary: () => ({ taskId: 'test', inserted: true }),
    });
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts[0]).toMatchObject({
      areaName: '广东省东莞市',
      coverage: 'nearby',
    });
  });

  it('does not clear or downgrade a known city-wide warning when only its detail fetch fails', async () => {
    removeWeatherAlertArea(GROUP, AREA);
    const name = '广东省深圳市坪山区';
    addWeatherAlertArea(GROUP, name, '101280609', { latitude: 22.7114, longitude: 114.3462, nearbyRadiusKm: 35 });
    const previous = normalized({
      areaName: '广东省深圳市',
      content: '发布全市雷电黄色预警信号。',
      coverage: 'local',
      distanceKm: null,
      expiresAt: '2026-09-14T00:00:00Z',
    });
    writeWeatherAlertAreaState(GROUP, name, [previous], '2026-09-13T00:00:00Z');
    const enqueue = vi.fn(() => ({ taskId: 'unused', inserted: true }));
    await runWeatherAlertTick({
      now: () => new Date('2026-09-13T00:15:00Z'),
      fetchAlertList: async () => [previous],
      enrichAlert: async () => ({
        ...previous,
        detailAvailable: false,
        content: null,
        type: null,
        level: null,
        expiresAt: null,
      }),
      enqueueAlertSummary: enqueue,
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(readWeatherAlertAreaState(GROUP, name)?.alerts[0]).toMatchObject({
      coverage: 'local',
      level: previous.level,
      expiresAt: previous.expiresAt,
      detailAvailable: false,
    });
  });
  it('drops stale comparison state when a location changes provider identity', () => {
    writeWeatherAlertAreaState(GROUP, AREA, [normalized()], '2026-08-26T00:00:00.000Z');
    addWeatherAlertLocation(GROUP, {
      areaName: AREA,
      provider: 'open-meteo',
      sourceLocationId: '22.7000,113.5000',
      latitude: 22.7,
      longitude: 113.5,
      timeZone: 'Asia/Shanghai',
    });
    expect(readWeatherAlertAreaState(GROUP, AREA)).toBeNull();
  });

  it('keeps local dedupe state while replacing China nearby geometry', () => {
    const local = normalized({ coverage: 'local', distanceKm: null });
    const nearby = normalized({
      areaName: '广东省广州市番禺区',
      file: 'nearby.html',
      identifier: 'nearby-1',
      coverage: 'nearby',
      distanceKm: 22.2,
    });
    writeWeatherAlertAreaState(GROUP, AREA, [local, nearby], '2026-08-26T00:00:00.000Z');

    addWeatherAlertArea(GROUP, AREA, '101280112', {
      latitude: 22.8,
      longitude: 113.54,
      nearbyRadiusKm: 35,
    });

    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toEqual([local]);
  });

  it('enqueues one change summary and stays silent for the identical next snapshot', async () => {
    const enqueue = vi.fn(() => ({ taskId: 'task-1', inserted: true }));
    const deps = {
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchAlertList: vi.fn(async () => [listItem()]),
      enrichAlert: vi.fn(async () => normalized()),
      enqueueAlertSummary: enqueue,
    };
    await runWeatherAlertTick(deps);
    await runWeatherAlertTick(deps);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const calls = enqueue.mock.calls as unknown as Array<[unknown, WeatherAlertTransition[]]>;
    expect(calls[0]?.[1][0]).toMatchObject({ areaName: AREA, kind: 'issued' });
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toHaveLength(1);
  });

  it('preserves state on short outages and sends one DM after twenty continuous minutes', async () => {
    let now = new Date('2026-08-26T00:00:00.000Z');
    let online = false;
    const dm = vi.fn(async () => undefined);
    const deps = {
      now: () => now,
      fetchAlertList: vi.fn(async () => {
        if (!online) throw new Error('offline');
        return [];
      }),
      deliverOutageNotice: dm,
      enqueueAlertSummary: vi.fn(() => ({ taskId: 'task', inserted: true })),
    };

    await runWeatherAlertTick(deps);
    now = new Date('2026-08-26T00:19:00.000Z');
    await runWeatherAlertTick(deps);
    expect(dm).not.toHaveBeenCalled();
    now = new Date('2026-08-26T00:20:00.000Z');
    await runWeatherAlertTick(deps);
    now = new Date('2026-08-26T01:00:00.000Z');
    await runWeatherAlertTick(deps);
    expect(dm).toHaveBeenCalledTimes(1);

    online = true;
    now = new Date('2026-08-26T01:05:00.000Z');
    await runWeatherAlertTick(deps);
    expect(getWeatherAlertMonitor(GROUP)?.failure_started_at).toBeNull();

    online = false;
    now = new Date('2026-08-26T01:10:00.000Z');
    await runWeatherAlertTick(deps);
    now = new Date('2026-08-26T01:30:00.000Z');
    await runWeatherAlertTick(deps);
    expect(dm).toHaveBeenCalledTimes(2);
  });

  it('labels and deduplicates a severe nearby China warning inside the configured radius', async () => {
    addWeatherAlertArea(GROUP, AREA, '101280112', {
      latitude: 22.8,
      longitude: 113.54,
      nearbyRadiusKm: 35,
    });
    const nearby: OfficialAlertListItem = {
      areaName: '广东省广州市番禺区',
      file: 'panyu-warning.html',
      identifier: 'panyu-warning-1',
      reference: 'panyu-warning-1',
      headline: '广东省广州市番禺区发布雷雨大风黄色预警信号',
      latitude: 22.94,
      longitude: 113.36,
    };
    const enqueue = vi.fn(() => ({ taskId: 'nearby-task', inserted: true }));
    const deps = {
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchAlertList: vi.fn(async () => [nearby]),
      enrichAlert: vi.fn(async (item: OfficialAlertListItem) =>
        normalized({ ...item, type: '雷雨大风', level: '橙色' }),
      ),
      enqueueAlertSummary: enqueue,
    };

    await runWeatherAlertTick(deps);
    await runWeatherAlertTick(deps);

    expect(enqueue).toHaveBeenCalledTimes(1);
    const calls = enqueue.mock.calls as unknown as Array<[unknown, WeatherAlertTransition[]]>;
    expect(calls[0]?.[1][0]).toMatchObject({
      areaName: AREA,
      kind: 'issued',
      current: {
        areaName: '广东省广州市番禺区',
        coverage: 'nearby',
        distanceKm: expect.any(Number),
      },
    });
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts[0]).toMatchObject({ coverage: 'nearby' });
  });

  it('announces clearance of a previously visible high-rank nearby warning', async () => {
    addWeatherAlertArea(GROUP, AREA, '101280112', {
      latitude: 22.8,
      longitude: 113.54,
      nearbyRadiusKm: 35,
    });
    writeWeatherAlertAreaState(
      GROUP,
      AREA,
      [
        normalized({
          areaName: '广东省广州市番禺区',
          file: 'panyu-warning.html',
          identifier: 'panyu-warning-1',
          coverage: 'nearby',
          distanceKm: 22.2,
          notificationSent: true,
        }),
      ],
      '2026-08-26T00:00:00.000Z',
    );
    const enqueue = vi.fn(() => ({ taskId: 'nearby-clearance', inserted: true }));

    await runWeatherAlertTick({
      now: () => new Date('2026-08-26T00:15:00.000Z'),
      fetchAlertList: vi.fn(async () => []),
      enqueueAlertSummary: enqueue,
    });

    expect(enqueue).toHaveBeenCalledOnce();
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toEqual([]);
  });

  it('uses the existing display rank and follows a notified downgrade until clearance', async () => {
    const a = normalized({ areaName: '广东省广州市番禺区', coverage: 'nearby', level: '蓝色' });
    const t = {
      areaName: AREA,
      kind: 'issued',
      previous: null,
      current: a,
      detectedAt: '2026-08-26T00:00:00Z',
    } as WeatherAlertTransition;
    expect(shouldNotifyTransition(t, 'china-weather')).toBe(false);
    expect(shouldNotifyTransition({ ...t, current: { ...a, level: '黄色' } }, 'china-weather')).toBe(false);
    expect(shouldNotifyTransition({ ...t, current: { ...a, level: '橙色' } }, 'china-weather')).toBe(true);
    expect(shouldNotifyTransition({ ...t, current: { ...a, level: 'Minor' } }, 'nws')).toBe(false);
    expect(shouldNotifyTransition({ ...t, current: { ...a, level: 'Moderate' } }, 'nws')).toBe(false);
    expect(shouldNotifyTransition({ ...t, current: { ...a, level: 'Severe' } }, 'nws')).toBe(true);
    expect(shouldNotifyTransition({ ...t, kind: 'cleared', current: null, previous: a }, 'china-weather')).toBe(false);
    expect(
      shouldNotifyTransition(
        { ...t, kind: 'cleared', current: null, previous: { ...a, notificationSent: true } },
        'china-weather',
      ),
    ).toBe(true);

    addWeatherAlertArea(GROUP, AREA, '101280112', { latitude: 22.8, longitude: 113.54, nearbyRadiusKm: 35 });
    writeWeatherAlertAreaState(GROUP, AREA, [{ ...a, level: '黄色', notificationSent: true }], t.detectedAt);
    const enqueue = vi.fn(() => ({ taskId: 'follow-risk', inserted: true }));
    const item = { ...listItem(), ...a, latitude: 22.94, longitude: 113.36 };
    const deps = {
      now: () => new Date('2026-08-26T00:15:00Z'),
      fetchAlertList: async () => [item],
      enrichAlert: async () => a,
      enqueueAlertSummary: enqueue,
    };
    await runWeatherAlertTick(deps);
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts[0]).toMatchObject({ level: '蓝色', notificationSent: true });
    await runWeatherAlertTick({ ...deps, fetchAlertList: async () => [] });
    expect(enqueue).toHaveBeenCalledTimes(2);
    const calls = enqueue.mock.calls as unknown as Array<[unknown, WeatherAlertTransition[]]>;
    expect(calls[1][1][0]).toMatchObject({ kind: 'cleared' });
  });

  it('keeps exact China warnings local and coordinate-free registrations exact-only', async () => {
    const nearby = {
      ...listItem(),
      areaName: '广东省广州市番禺区',
      identifier: 'panyu-warning-1',
      file: 'panyu-warning.html',
      latitude: 22.94,
      longitude: 113.36,
    };
    const enqueue = vi.fn(() => ({ taskId: 'exact-only', inserted: true }));
    await runWeatherAlertTick({
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchAlertList: vi.fn(async () => [listItem(), nearby]),
      enrichAlert: vi.fn(async (item: OfficialAlertListItem) => normalized({ ...item })),
      enqueueAlertSummary: enqueue,
    });

    const calls = enqueue.mock.calls as unknown as Array<[unknown, WeatherAlertTransition[]]>;
    expect(calls[0]?.[1]).toEqual([
      expect.objectContaining({
        areaName: AREA,
        current: expect.objectContaining({ areaName: AREA, coverage: 'local', distanceKm: null }),
      }),
    ]);
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toHaveLength(1);
  });

  it('stays silent on a healthy evening with no warning changes', async () => {
    const daily = vi.fn(() => ({ taskId: 'unused', inserted: true }));
    const summary = vi.fn(() => ({ taskId: 'unused', inserted: true }));
    const deps = {
      now: () => new Date('2026-08-26T12:01:00.000Z'),
      fetchAlertList: vi.fn(async () => []),
      enqueueDailySummary: daily,
      enqueueAlertSummary: summary,
    };
    await runWeatherAlertTick(deps);
    await runWeatherAlertTick(deps);
    expect(daily).not.toHaveBeenCalled();
    expect(summary).not.toHaveBeenCalled();
  });

  it('polls an NWS point without calling the China national list and deduplicates the result', async () => {
    const boston = '美国马萨诸塞州波士顿 Waterfront/Seaport';
    removeWeatherAlertArea(GROUP, AREA);
    addWeatherAlertLocation(GROUP, {
      areaName: boston,
      provider: 'nws',
      sourceLocationId: '42.3503,-71.0424',
      latitude: 42.3503,
      longitude: -71.0424,
      timeZone: 'America/New_York',
    });
    const alert: NormalizedWeatherAlert = {
      areaName: boston,
      file: 'urn:oid:nws:test',
      identifier: 'urn:oid:nws:test',
      reference: 'urn:oid:nws:test',
      headline: 'Severe Thunderstorm Warning issued for Boston',
      type: 'Severe Thunderstorm Warning',
      level: 'Severe',
      issuedAt: '2026-08-26T12:00:00-04:00',
      expiresAt: '2026-08-26T13:00:00-04:00',
      content: 'Move indoors.',
      detailAvailable: true,
      sourceUrl: 'https://api.weather.gov/alerts/urn:oid:nws:test',
    };
    const china = vi.fn(async () => []);
    const nws = vi.fn(async () => [alert]);
    const enqueue = vi.fn(() => ({ taskId: 'nws-task', inserted: true }));
    const deps = {
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchAlertList: china,
      fetchNwsAlerts: nws,
      enqueueAlertSummary: enqueue,
    };

    await runWeatherAlertTick(deps);
    await runWeatherAlertTick(deps);
    expect(china).not.toHaveBeenCalled();
    expect(nws).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(readWeatherAlertAreaState(GROUP, boston)?.alerts).toEqual([alert]);
  });

  it('routes non-NWS international alerts through the provider dispatcher', async () => {
    const penang = '马来西亚槟城';
    removeWeatherAlertArea(GROUP, AREA);
    addWeatherAlertLocation(GROUP, {
      areaName: penang,
      provider: 'met-malaysia',
      sourceLocationId: 'St003',
      timeZone: 'Asia/Kuala_Lumpur',
      providerConfig: { matchTerms: ['Penang', 'Pulau Pinang'] },
    });
    const china = vi.fn(async () => []);
    const international = vi.fn(async (_area: WeatherAlertAreaRow) => []);

    await runWeatherAlertTick({
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchAlertList: china,
      fetchProviderAlerts: international,
      enqueueAlertSummary: vi.fn(() => ({ taskId: 'unused', inserted: true })),
    });

    expect(china).not.toHaveBeenCalled();
    expect(international).toHaveBeenCalledTimes(1);
    expect(international.mock.calls[0]?.[0]).toMatchObject({
      provider: 'met-malaysia',
      source_location_id: 'St003',
    });
    expect(readWeatherAlertAreaState(GROUP, penang)?.alerts).toEqual([]);
  });

  it('observes independently matched locations that share one country feed', async () => {
    removeWeatherAlertArea(GROUP, AREA);
    for (const [name, term] of [
      ['德国柏林', 'Berlin'],
      ['德国慕尼黑', 'München'],
    ] as const) {
      addWeatherAlertLocation(GROUP, {
        areaName: name,
        provider: 'meteoalarm',
        sourceLocationId: 'germany',
        latitude: 51,
        longitude: 10,
        timeZone: 'Europe/Berlin',
        providerConfig: { matchTerms: [term] },
      });
    }
    const international = vi.fn(async (location: WeatherAlertAreaRow): Promise<NormalizedWeatherAlert[]> => [
      {
        areaName: location.area_name,
        file: `warning-${location.area_name}`,
        identifier: `warning-${location.area_name}`,
        reference: location.provider_config_json,
        headline: `Warning for ${location.area_name}`,
        type: 'Thunderstorm',
        level: 'Minor',
        issuedAt: '2026-08-26T00:00:00Z',
        expiresAt: '2026-08-26T02:00:00Z',
        content: null,
        detailAvailable: false,
        sourceUrl: 'https://feeds.meteoalarm.org/',
      },
    ]);

    await runWeatherAlertTick({
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchProviderAlerts: international,
      enqueueAlertSummary: vi.fn(() => ({ taskId: 'shared-feed', inserted: true })),
    });

    expect(international).toHaveBeenCalledTimes(2);
    expect(readWeatherAlertAreaState(GROUP, '德国柏林')?.alerts).toHaveLength(1);
    expect(readWeatherAlertAreaState(GROUP, '德国慕尼黑')?.alerts).toHaveLength(1);
  });

  it('preserves a failed NWS point while still delivering a China warning change', async () => {
    const boston = '美国马萨诸塞州波士顿 Waterfront/Seaport';
    addWeatherAlertLocation(GROUP, {
      areaName: boston,
      provider: 'nws',
      sourceLocationId: '42.3503,-71.0424',
      latitude: 42.3503,
      longitude: -71.0424,
      timeZone: 'America/New_York',
    });
    const priorNws: NormalizedWeatherAlert = {
      areaName: boston,
      file: 'urn:oid:nws:prior',
      identifier: 'urn:oid:nws:prior',
      reference: 'urn:oid:nws:prior',
      headline: 'Prior NWS warning',
      type: 'Coastal Flood Advisory',
      level: 'Minor',
      issuedAt: '2026-08-25T12:00:00-04:00',
      expiresAt: null,
      content: null,
      detailAvailable: true,
      sourceUrl: 'https://api.weather.gov/alerts/urn:oid:nws:prior',
    };
    writeWeatherAlertAreaState(GROUP, boston, [priorNws], '2026-08-25T16:00:00.000Z');
    const enqueue = vi.fn(() => ({ taskId: 'partial-task', inserted: true }));

    await runWeatherAlertTick({
      now: () => new Date('2026-08-26T00:00:00.000Z'),
      fetchAlertList: vi.fn(async () => [listItem()]),
      enrichAlert: vi.fn(async () => normalized()),
      fetchNwsAlerts: vi.fn(async () => {
        throw new Error('NWS offline');
      }),
      enqueueAlertSummary: enqueue,
    });

    const calls = enqueue.mock.calls as unknown as Array<[unknown, WeatherAlertTransition[]]>;
    expect(calls[0]?.[1]).toEqual([expect.objectContaining({ areaName: AREA, kind: 'issued' })]);
    expect(readWeatherAlertAreaState(GROUP, boston)?.alerts).toEqual([priorNws]);
    expect(getWeatherAlertMonitor(GROUP)?.failure_started_at).toBe('2026-08-26T00:00:00.000Z');
  });

  it('retries the 08:00 daily forecast after an incomplete fetch and enqueues it once per date', async () => {
    getDb().prepare(`UPDATE weather_monitors SET daily_hour_local = 8 WHERE agent_group_id = ?`).run(GROUP);
    let forecastOnline = false;
    const daily = vi.fn(async () => {
      if (!forecastOnline) throw new Error('period forecast unavailable');
      return { taskId: 'daily-1', inserted: true };
    });
    const deps = {
      now: () => new Date('2026-08-26T00:01:00.000Z'),
      fetchAlertList: vi.fn(async () => []),
      enqueueDailySummary: daily,
    };

    await runWeatherAlertTick(deps);
    expect(daily).toHaveBeenCalledTimes(1);
    expect(getWeatherAlertMonitor(GROUP)?.last_daily_date).toBeNull();

    forecastOnline = true;
    await runWeatherAlertTick(deps);
    await runWeatherAlertTick(deps);
    expect(daily).toHaveBeenCalledTimes(2);
    expect(getWeatherAlertMonitor(GROUP)?.last_daily_date).toBe('2026-08-26');
  });

  it('can deliver a period forecast while preserving a failed official-warning observation', async () => {
    getDb().prepare(`UPDATE weather_monitors SET daily_hour_local = 8 WHERE agent_group_id = ?`).run(GROUP);
    writeWeatherAlertAreaState(GROUP, AREA, [normalized()], '2026-08-25T23:30:00Z');
    const daily = vi.fn(() => ({ taskId: 'daily-period', inserted: true }));
    await runWeatherAlertTick({
      now: () => new Date('2026-08-26T00:05:00Z'),
      fetchAlertList: async () => {
        throw new Error('warning feed down');
      },
      enqueueDailySummary: daily,
    });
    expect(daily).toHaveBeenCalledTimes(1);
    expect(readWeatherAlertAreaState(GROUP, AREA)?.alerts).toHaveLength(1);
    expect(getWeatherAlertMonitor(GROUP)?.failure_started_at).toBeTruthy();
    expect(getWeatherAlertMonitor(GROUP)?.last_daily_date).toBe('2026-08-26');
  });

  it('runs rain reminders only after the digest, before 23 h, and every other tick', async () => {
    getDb().prepare(`UPDATE weather_monitors SET daily_hour_local = 8 WHERE agent_group_id = ?`).run(GROUP);
    const remind = vi.fn(async () => null);
    let now = new Date('2026-09-01T00:05:00Z');
    const deps = {
      now: () => now,
      fetchAlertList: vi.fn(async () => []),
      enqueueDailySummary: vi.fn(() => ({ taskId: 'daily', inserted: true })),
      enqueueRainReminders: remind,
    };
    await runWeatherAlertTick(deps);
    expect(remind).not.toHaveBeenCalled();
    now = new Date('2026-09-01T00:20:00Z');
    await runWeatherAlertTick(deps);
    expect(remind).toHaveBeenCalledTimes(1);
    now = new Date('2026-09-01T00:35:00Z');
    await runWeatherAlertTick(deps);
    expect(remind).toHaveBeenCalledTimes(1);
    now = new Date('2026-09-01T00:50:00Z');
    await runWeatherAlertTick(deps);
    expect(remind).toHaveBeenCalledTimes(2);
    now = new Date('2026-09-01T15:30:00Z');
    await runWeatherAlertTick(deps);
    expect(remind).toHaveBeenCalledTimes(2);
  });

  it('keeps the warning check running when reminders fail', async () => {
    getDb()
      .prepare(`UPDATE weather_monitors SET last_daily_date = ? WHERE agent_group_id = ?`)
      .run('2027-01-01', GROUP);
    const remind = vi.fn(async () => {
      throw new Error('reminders down');
    });
    await expect(
      runWeatherAlertTick({
        now: () => new Date('2027-01-01T02:00:00Z'),
        fetchAlertList: vi.fn(async () => []),
        enqueueRainReminders: remind,
      }),
    ).resolves.toBeUndefined();
    expect(remind).toHaveBeenCalledTimes(1);
    expect(getWeatherAlertMonitor(GROUP)?.failure_started_at).toBeFalsy();
  });
});
