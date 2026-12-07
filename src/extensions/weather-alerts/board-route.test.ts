import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../shared/db/index.js';
import { createSession } from '../../shared/db/sessions.js';
import type {
  WeatherForecast,
  WeatherHistory,
  WeatherOutlook,
  WeatherOverview,
} from '../../shared/contracts/shared/weather-wire.js';
import {
  BOARD_READ_BUDGET_MS,
  clusterPlaces,
  createWeatherBoardRoute,
  fittedBounds,
  WEATHER_BOARD_PREFIX,
} from './board-route.js';
import { addWeatherAlertLocation, upsertWeatherAlertMonitor, writeWeatherAlertAreaState } from './store.js';
import type { WeatherMapCurrent, WeatherMapPlace, WeatherNeighborhood } from './map-types.js';
import type { NormalizedWeatherAlert, WeatherAlertSubscriptionRow } from './types.js';

const NOW = Date.parse('2026-11-03T06:00:00Z');
const GROUP = 'weather-agent';

const PLACES = {
  'Alpha Town': { latitude: 22.5, longitude: 114.0 },
  'Beta Town': { latitude: 22.8, longitude: 114.3 },
  'Gamma City': { latitude: 42.3, longitude: -71.0 },
} as const;

function seed(): void {
  createAgentGroup({
    id: GROUP,
    name: 'Weather',
    folder: GROUP,
    created_at: new Date(NOW).toISOString(),
  });
  const now = new Date(NOW).toISOString();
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
    id: 'session',
    agent_group_id: GROUP,
    messaging_group_id: 'weather-mg',
    thread_id: 'topic-1',
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now,
  });
  upsertWeatherAlertMonitor({ agentGroupId: GROUP, sessionId: 'session', notifyUserId: null });
  for (const [name, { latitude, longitude }] of Object.entries(PLACES))
    addWeatherAlertLocation(GROUP, {
      areaName: name,
      provider: 'open-meteo',
      sourceLocationId: name,
      latitude,
      longitude,
      timeZone: 'UTC',
    });
}

function alert(identifier: string, overrides: Partial<NormalizedWeatherAlert> = {}): NormalizedWeatherAlert {
  return {
    areaName: 'Alpha Town',
    file: `${identifier}.html`,
    identifier,
    reference: '',
    headline: `Warning ${identifier}`,
    type: 'Heavy rain',
    level: 'Moderate',
    issuedAt: new Date(NOW - 3_600_000).toISOString(),
    expiresAt: new Date(NOW + 3_600_000).toISOString(),
    content: null,
    detailAvailable: false,
    sourceUrl: `https://example.invalid/${identifier}`,
    ...overrides,
  };
}

function place(row: WeatherAlertSubscriptionRow, name: string, focus: boolean, offset = 0): WeatherMapPlace {
  return {
    id: focus ? row.area_name : `${row.area_name}:${name}`,
    name,
    fullName: name,
    latitude: (row.latitude ?? 0) + offset,
    longitude: (row.longitude ?? 0) + offset,
    focus,
    source: 'test',
  };
}

async function neighborhood(area: WeatherAlertSubscriptionRow): Promise<WeatherNeighborhood> {
  const focus = place(area, area.area_name, true);
  return {
    focus,
    places: [focus, place(area, 'North Village', false, 0.05), place(area, 'South Village', false, -0.05)],
    unresolved: [],
  };
}

const READING: WeatherMapCurrent = { temperatureC: 24.4, code: 3, time: new Date(NOW).toISOString(), isDay: true };
const fetchSpy = vi.fn();

function route(overrides: Parameters<typeof createWeatherBoardRoute>[0] = {}) {
  return createWeatherBoardRoute({
    now: () => NOW,
    neighborhood,
    current: async (places) => new Map(places.map((p) => [p.id, READING])),
    hourly: async (places) => ({
      hours: Array.from({ length: 49 }, (_, i) => new Date(NOW + i * 3_600_000).toISOString()),
      places: Object.fromEntries(
        places.map((p) => [
          p.id,
          {
            temperatureC: Array.from({ length: 49 }, (_, i) => 20 + i),
            code: Array(49).fill(3),
            isDay: Array(49).fill(true),
          },
        ]),
      ),
    }),
    mapboxToken: () => 'pk.test',
    ...overrides,
  });
}

async function get<T>(
  handler: ReturnType<typeof route>,
  path: string,
  method = 'GET',
): Promise<{ status: number; body: T }> {
  let status = 0;
  let text = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk: string) => {
      text = chunk;
    },
  };
  const url = `${WEATHER_BOARD_PREFIX}${path}`;
  const handled = await handler.handle(method, url.split('?')[0], { url } as never, res as never, {} as never);
  expect(handled).toBe(true);
  return { status, body: JSON.parse(text) as T };
}

beforeEach(() => {
  runMigrations(initTestDb());
  seed();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  closeDb();
  fetchSpy.mockReset();
  vi.unstubAllGlobals();
});

describe('weather board route', () => {
  it('declares no exemption from the board gates and serves only GET', async () => {
    const handler = route();
    expect(handler.name).toBe('weather-alerts');
    expect(handler.pathPrefix).toBe(WEATHER_BOARD_PREFIX);
    expect(handler.matches).toBeUndefined();
    expect(handler.upgrade).toBeUndefined();
    expect((await get(handler, 'overview', 'POST')).status).toBe(405);
    expect((await get(handler, 'nothing')).status).toBe(404);
  });

  it('groups places within 300 km and fits each group around its places and towns', async () => {
    const { body } = await get<WeatherOverview>(route(), 'overview');
    expect(body.mapboxToken).toBe('pk.test');
    expect(body.groups.map((g) => g.places.map((p) => p.id))).toEqual([['Alpha Town', 'Beta Town'], ['Gamma City']]);
    const [near, far] = body.groups;
    [113.95, 22.45, 114.35, 22.85].forEach((value, i) => expect(near.bounds[i]).toBeCloseTo(value, 5));
    expect(near.places[0].towns.map((t) => t.name).sort()).toEqual(['North Village', 'South Village']);
    expect(near.places[0].current).toEqual({ temperatureC: 24.4, code: 3, isDay: true });
    expect(far.bounds[2] - far.bounds[0]).toBeCloseTo(0.2, 5);
  });

  it('asks for now only for registered places and reads the towns from the hourly forecast', async () => {
    const asked: string[][] = [];
    const { body } = await get<WeatherOverview>(
      route({
        current: async (places) => {
          asked.push(places.map((p) => p.id));
          return new Map(places.map((p) => [p.id, READING]));
        },
      }),
      'overview',
    );
    expect(asked.flat().sort()).toEqual(['Alpha Town', 'Beta Town', 'Gamma City']);
    expect(body.groups[0].places[0].towns.map((t) => t.current)).toEqual([
      { temperatureC: 20, code: 3, isDay: true },
      { temperatureC: 20, code: 3, isDay: true },
    ]);
  });

  it('keeps a town reading when the hourly forecast is a few hours old', async () => {
    const { body } = await get<WeatherOverview>(
      route({
        hourly: async (places) => ({
          hours: Array.from({ length: 77 }, (_, i) => new Date(NOW + i * 3_600_000).toISOString()),
          places: Object.fromEntries(places.map((p) => [p.id, { temperatureC: [19.5], code: [61], isDay: [false] }])),
        }),
      }),
      'overview',
    );
    expect(body.groups[0].places[0].towns[0].current).toEqual({ temperatureC: 19.5, code: 61, isDay: false });
  });

  it('shows a town without a reading when the hourly forecast fails', async () => {
    const { body } = await get<WeatherOverview>(
      route({
        hourly: async () => {
          throw new Error('down');
        },
      }),
      'overview',
    );
    expect(body.groups[0].places[0].towns.every((t) => t.current === null)).toBe(true);
  });

  it('sends no map token when none is configured', async () => {
    const { body } = await get<WeatherOverview>(route({ mapboxToken: () => undefined }), 'overview');
    expect(body.mapboxToken).toBeNull();
  });

  it('lists only the fresh stored warnings that are still in effect', async () => {
    const at = new Date(NOW - 5 * 60_000).toISOString();
    writeWeatherAlertAreaState(
      GROUP,
      'Alpha Town',
      [alert('live'), alert('over', { expiresAt: new Date(NOW - 60_000).toISOString() })],
      at,
    );
    writeWeatherAlertAreaState(GROUP, 'Beta Town', [alert('old')], new Date(NOW - 3 * 3_600_000).toISOString());
    const { body } = await get<WeatherOverview>(route(), 'overview');
    const [alpha, beta] = body.groups[0].places;
    expect(alpha.warnings).toEqual([
      expect.objectContaining({
        id: 'live',
        headline: 'Warning live',
        provider: 'open-meteo',
        url: 'https://example.invalid/live',
        partial: false,
      }),
    ]);
    expect(beta.warnings).toEqual([]);
  });

  it('shows the registered places alone while the neighborhood is unavailable', async () => {
    const { body } = await get<WeatherOverview>(
      route({
        neighborhood: async () => {
          throw new Error('no geography');
        },
      }),
      'overview',
    );
    expect(body.groups[0].places.map((p) => p.towns)).toEqual([[], []]);
  });

  it('reads today only from the cache and never asks QWeather', async () => {
    const { body } = await get<WeatherOverview>(route({ periods: undefined }), 'overview');
    expect(body.groups[0].places[0].today).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns 48 hours for a registered place and its towns', async () => {
    const handler = route();
    const { body } = await get<WeatherForecast>(handler, 'forecast?location=Alpha%20Town');
    expect(body.hours).toHaveLength(49);
    expect(Object.keys(body.places).sort()).toEqual([
      'Alpha Town',
      'Alpha Town:North Village',
      'Alpha Town:South Village',
    ]);
    expect((await get(handler, 'forecast?location=Nowhere')).status).toBe(404);
    expect((await get(handler, 'forecast')).status).toBe(400);
  });

  it('returns the outlook of a registered place and hides a part that fails without losing the others', async () => {
    const hours = Array.from({ length: 77 }, (_, i) => new Date(NOW + i * 3_600_000).toISOString());
    const rainy = {
      hours,
      places: {
        'Alpha Town': {
          temperatureC: hours.map(() => 20),
          code: hours.map(() => 3),
          isDay: hours.map(() => true),
          precipitationMm: hours.map((_, i) => (i === 3 ? 0.5 : 0)),
          precipitationProbability: hours.map(() => 40),
        },
      },
    };
    const days = [
      { date: '2026-11-03', code: 3, lowC: 18, highC: 24, precipitationMm: 0.5, precipitationProbability: 40 },
    ];
    const handler = route({
      hourly: async () => rainy,
      days: async () => days,
      nowcast: async () => {
        throw new Error('nowcast down');
      },
      air: async () => {
        throw new Error('air down');
      },
    });
    const { status, body } = await get<WeatherOutlook>(handler, 'outlook?location=Alpha%20Town');
    expect(status).toBe(200);
    expect(body.timeZone).toBe('UTC');
    expect(body.days).toEqual(days);
    expect(body.nowcast).toBeNull();
    expect(body.air).toBeNull();
    expect(body.periods?.map((p) => p.key)).toEqual(['today', 'tomorrow', 'dayAfter']);
    expect(body.periods?.[0]).toEqual({ key: 'today', precipitationMm: 0.5, maxProbability: 40 });
    expect((await get(handler, 'outlook?location=Nowhere')).status).toBe(404);
    expect((await get(handler, 'outlook')).status).toBe(400);
  });

  it('leaves the rain periods out when the hourly forecast fails', async () => {
    const handler = route({
      hourly: async () => {
        throw new Error('down');
      },
      days: async () => [],
      nowcast: async () => ({ stepMinutes: 15, interpolated: true, cells: [] }),
      air: async () => {
        throw new Error('air down');
      },
    });
    const { body } = await get<WeatherOutlook>(handler, 'outlook?location=Alpha%20Town');
    expect(body.periods).toBeNull();
    expect(body.nowcast).not.toBeNull();
  });

  it('lists the last days of warnings with their start, end and end reason', async () => {
    const t = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
    writeWeatherAlertAreaState(GROUP, 'Alpha Town', [alert('gone')], t(30));
    writeWeatherAlertAreaState(GROUP, 'Alpha Town', [], t(20));
    writeWeatherAlertAreaState(GROUP, 'Beta Town', [alert('active')], t(2));
    writeWeatherAlertAreaState(GROUP, 'Gamma City', [alert('ancient')], t(24 * 20));
    writeWeatherAlertAreaState(GROUP, 'Gamma City', [], t(24 * 19));
    const handler = route();
    const { body } = await get<WeatherHistory>(handler, 'alerts/history?days=7');
    expect(body.alerts.map((a) => [a.place, a.headline, a.startedAt, a.endedAt, a.endReason])).toEqual([
      ['Beta Town', 'Warning active', t(2), null, null],
      ['Alpha Town', 'Warning gone', t(30), t(20), 'cleared'],
    ]);
    expect((await get(handler, 'alerts/history?days=0')).status).toBe(400);
    expect((await get(handler, 'alerts/history?days=x')).status).toBe(400);
  });
});

describe('answer budget', () => {
  afterEach(() => vi.useRealTimers());
  const never = () => new Promise<never>(() => undefined);

  async function answerAfter(ms: number, handler: ReturnType<typeof route>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let settled = false;
    const pending = get<WeatherOverview>(handler, 'overview').finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(ms);
    return { settled, pending };
  }

  it('answers within three seconds with the registered places when every source hangs', async () => {
    expect(BOARD_READ_BUDGET_MS).toBe(3_000);
    const { settled, pending } = await answerAfter(
      BOARD_READ_BUDGET_MS,
      route({ neighborhood: never, current: never, hourly: never }),
    );
    expect(settled).toBe(true);
    const { status, body } = await pending;
    expect(status).toBe(200);
    expect(body.groups.flatMap((g) => g.places.map((p) => [p.id, p.current, p.towns.length]))).toEqual([
      ['Alpha Town', null, 0],
      ['Beta Town', null, 0],
      ['Gamma City', null, 0],
    ]);
  });

  it('uses the readings that arrived when the budget ends and leaves the towns blank', async () => {
    const { settled, pending } = await answerAfter(BOARD_READ_BUDGET_MS, route({ hourly: never }));
    expect(settled).toBe(true);
    const { body } = await pending;
    const alpha = body.groups[0].places[0];
    expect(alpha.current).toEqual({ temperatureC: 24.4, code: 3, isDay: true });
    expect(alpha.towns.map((t) => t.current)).toEqual([null, null]);
  });

  it('answers at once when the cache has everything, without waiting for the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { status } = await get<WeatherOverview>(route(), 'overview');
    expect(status).toBe(200);
  });

  it('starts the current weather and every place forecast together', async () => {
    const started: string[] = [];
    const slow = <T>(label: string, value: T) =>
      new Promise<T>((resolve) => {
        started.push(label);
        setTimeout(() => resolve(value), 20);
      });
    await get<WeatherOverview>(
      route({
        current: (places) => slow('current', new Map(places.map((p) => [p.id, READING]))),
        hourly: (places) => slow(`hourly ${places[0].id}`, { hours: [], places: {} }),
      }),
      'overview',
    );
    expect(started).toEqual(['current', 'hourly Alpha Town', 'hourly Beta Town', 'hourly Gamma City']);
  });

  it('hands every read the cache budget: serve a copy past its TTL, wait no longer than what is left', async () => {
    const budgets: Array<{ serveStale?: boolean; maxWaitMs?: number }> = [];
    const spy = route({
      current: async (places, _now, budget) => {
        budgets.push(budget);
        return new Map(places.map((p) => [p.id, READING]));
      },
      hourly: async (_places, _now, budget) => {
        budgets.push(budget);
        return { hours: [], places: {} };
      },
    });
    await get(spy, 'overview');
    await get(spy, 'forecast?location=Alpha%20Town');
    await get(spy, 'outlook?location=Alpha%20Town');
    expect(budgets.length).toBeGreaterThanOrEqual(5);
    for (const budget of budgets) {
      expect(budget.serveStale).toBe(true);
      expect(budget.maxWaitMs).toBeGreaterThan(0);
      expect(budget.maxWaitMs).toBeLessThanOrEqual(BOARD_READ_BUDGET_MS);
    }
  });
});

describe('place names', () => {
  it('shows the short name the push map uses', async () => {
    const { body } = await get<WeatherOverview>(
      route({
        neighborhood: async (area) => {
          const focus = { ...place(area, '广东省深圳市坪山区', true), fullName: '广东省深圳市坪山区' };
          return { focus, places: [focus], unresolved: [] };
        },
      }),
      'overview',
    );
    expect(body.groups[0].places[0].name).toBe('坪山区');
  });
});

describe('place grouping', () => {
  it('links places through a chain of neighbours', () => {
    const line = [0, 2, 4, 6].map((longitude) => ({ latitude: 0, longitude }));
    expect(clusterPlaces(line)).toHaveLength(1);
    expect(clusterPlaces([...line, { latitude: 0, longitude: 40 }])).toHaveLength(2);
  });

  it('gives a lone point a box of at least 0.2 degrees', () => {
    [19.9, 9.9, 20.1, 10.1].forEach((value, i) =>
      expect(fittedBounds([{ latitude: 10, longitude: 20 }])[i]).toBeCloseTo(value, 5),
    );
  });
});
