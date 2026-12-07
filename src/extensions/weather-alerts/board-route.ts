import type http from 'node:http';

import { getDb } from '../../shared/db/connection.js';
import { timingStage } from '../../shared/runtime-board/request-timing.js';
import type { BoardRoute } from '../../shared/contracts/host-service.js';
import type {
  WeatherAir,
  WeatherFocusPlace as PanelFocusPlace,
  WeatherNowcast,
  WeatherOutlook,
  WeatherOutlookDay,
  WeatherGroup as PanelGroup,
  WeatherHistoryRow,
  WeatherPlace as PanelPlace,
  WeatherWarning as PanelWarning,
} from '../../shared/contracts/shared/weather-wire.js';
import { coversWeatherPlace, registeredAreaWarningCoverage, shortWeatherPlaceName } from './map-coverage.js';
import { weatherForecastDate } from './map-forecast.js';
import { distanceBetweenPlaces } from './map-geography.js';
import { fetchMapHourlyForecast, type HourlyForecast } from './map-hourly.js';
import { weatherMapRuntime } from './map-runtime.js';
import { createPlaceResolver, type Resolved } from './place-resolver.js';
import { fetchMapCurrentWeather } from './map-weather.js';
import type { WeatherReadBudget } from './map-cache.js';
import { fetchAir, fetchNowcast, fetchOutlookDays } from './map-outlook.js';
import { rainPeriods } from '../../shared/contracts/shared/weather-outlook.js';
import { readCachedQWeatherPeriods, type QWeatherPeriod } from './qweather-source.js';
import { readFreshWeatherAlertAreaState, readDigestDays } from './store.js';
import type { WeatherMapCurrent, WeatherMapPlace, WeatherNeighborhood } from './map-types.js';
import type { NormalizedWeatherAlert, WeatherAlertMonitor, WeatherAlertSubscriptionRow } from './types.js';

export const WEATHER_BOARD_PREFIX = '/api/runtime-board/weather-alerts/';
export const GROUP_LINK_KM = 300;
export const BOARD_READ_BUDGET_MS = 3_000;
const PERIODS_WAIT_MS = 500;
const MIN_SPAN_DEG = 0.2;
const DAY_MS = 24 * 60 * 60_000;
export const MAX_HISTORY_DAYS = 30;

export interface WeatherBoardDeps {
  now?: () => number;
  monitors?: () => WeatherAlertMonitor[];
  neighborhood?: (area: WeatherAlertSubscriptionRow) => Promise<WeatherNeighborhood>;
  current?: (
    places: readonly WeatherMapPlace[],
    now: number,
    budget: WeatherReadBudget,
  ) => Promise<Map<string, WeatherMapCurrent>>;
  hourly?: (places: readonly WeatherMapPlace[], now: number, budget: WeatherReadBudget) => Promise<HourlyForecast>;
  periods?: (place: WeatherMapPlace, date: string, timeZone: string, now: number) => Promise<QWeatherPeriod[] | null>;
  days?: (
    place: WeatherMapPlace,
    timeZone: string,
    now: number,
    budget: WeatherReadBudget,
  ) => Promise<WeatherOutlookDay[]>;
  nowcast?: (place: WeatherMapPlace, now: number, budget: WeatherReadBudget) => Promise<WeatherNowcast>;
  air?: (place: WeatherMapPlace, timeZone: string, now: number, budget: WeatherReadBudget) => Promise<WeatherAir>;
  mapboxToken?: () => string | undefined;
  digestLines?: (area: WeatherAlertSubscriptionRow, date: string) => string[];
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function isoTime(value: string | null | undefined, chinaLocal: boolean): string | null {
  if (!value) return null;
  const unzoned = chinaLocal && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value);
  const ms = Date.parse(unzoned ? `${value.replace(' ', 'T')}+08:00` : value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function panelWarning(
  alert: NormalizedWeatherAlert,
  area: WeatherAlertSubscriptionRow,
  partial: boolean,
): PanelWarning {
  const provider = alert.sourceProvider === 'qweather' ? 'china-weather' : area.provider;
  const chinaLocal = provider === 'china-weather';
  return {
    id: alert.identifier || alert.file,
    type: alert.type,
    level: alert.level,
    headline: alert.headline,
    provider,
    issuedAt: isoTime(alert.issuedAt, chinaLocal),
    expiresAt: isoTime(alert.sourceTimes?.ends ?? alert.expiresAt, chinaLocal),
    url: alert.sourceUrl,
    partial,
  };
}

function within<T>(job: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    job.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function budgetClock(): () => WeatherReadBudget {
  const endsAt = Date.now() + BOARD_READ_BUDGET_MS;
  return () => ({ serveStale: true, maxWaitMs: Math.max(0, endsAt - Date.now()) });
}

export function clusterPlaces<T extends { latitude: number; longitude: number }>(places: readonly T[]): T[][] {
  const parent = places.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < places.length; i++)
    for (let j = i + 1; j < places.length; j++)
      if (distanceBetweenPlaces(places[i], places[j]) <= GROUP_LINK_KM) parent[find(j)] = find(i);
  const groups = new Map<number, T[]>();
  places.forEach((place, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), place]));
  return [...groups.values()];
}

export function fittedBounds(
  points: ReadonlyArray<{ latitude: number; longitude: number }>,
): [number, number, number, number] {
  const lons = points.map((p) => p.longitude);
  const lats = points.map((p) => p.latitude);
  let [west, east] = [Math.min(...lons), Math.max(...lons)];
  let [south, north] = [Math.min(...lats), Math.max(...lats)];
  if (east - west < MIN_SPAN_DEG) {
    const mid = (east + west) / 2;
    [west, east] = [mid - MIN_SPAN_DEG / 2, mid + MIN_SPAN_DEG / 2];
  }
  if (north - south < MIN_SPAN_DEG) {
    const mid = (north + south) / 2;
    [south, north] = [mid - MIN_SPAN_DEG / 2, mid + MIN_SPAN_DEG / 2];
  }
  return [west, south, east, north];
}

export function createWeatherBoardRoute(deps: WeatherBoardDeps = {}): BoardRoute {
  const nowOf = () => (deps.now ?? Date.now)();
  const { registeredAreas, registeredOnly, uniqueById, resolvePlaces } = createPlaceResolver(deps);
  const currentOf =
    deps.current ??
    ((places, now, budget) =>
      fetchMapCurrentWeather(places, { now, cacheRoot: weatherMapRuntime().cacheRoot, ...budget }));
  const hourlyOf =
    deps.hourly ??
    ((places, now, budget) =>
      fetchMapHourlyForecast(places, { now, cacheRoot: weatherMapRuntime().cacheRoot, ...budget }));
  const periodsOf =
    deps.periods ??
    ((place, date, timeZone, now) =>
      readCachedQWeatherPeriods(place, date, timeZone, { now, cacheRoot: weatherMapRuntime().cacheRoot }));
  const cacheRoot = () => weatherMapRuntime().cacheRoot;
  const daysOf =
    deps.days ?? ((place, tz, now, budget) => fetchOutlookDays(place, tz, { now, cacheRoot: cacheRoot(), ...budget }));
  const nowcastOf =
    deps.nowcast ?? ((place, now, budget) => fetchNowcast(place, { now, cacheRoot: cacheRoot(), ...budget }));
  const airOf =
    deps.air ?? ((place, tz, now, budget) => fetchAir(place, tz, { now, cacheRoot: cacheRoot(), ...budget }));
  const tokenOf = deps.mapboxToken ?? (() => weatherMapRuntime().mapboxPublicToken);
  const digestLinesOf =
    deps.digestLines ??
    ((area, date) =>
      (readDigestDays(area.agent_group_id, area.area_name, date, date)[0]?.lines ?? [])
        .filter((line) => line.kind !== 'warning')
        .map((line) => line.text));

  async function overview(now: number) {
    const budget = budgetClock();
    const gathered = {
      places: null as Resolved[] | null,
      current: new Map<string, WeatherMapCurrent>(),
      hourly: new Map<string, HourlyForecast | null>(),
    };
    const gather = async (): Promise<void> => {
      const located = await timingStage('weather.locate', () => resolvePlaces());
      gathered.places = located;
      await Promise.all([
        timingStage('weather.current', () =>
          currentOf(
            located.map((p) => p.focus),
            now,
            budget(),
          ),
        ).then(
          (map) => {
            gathered.current = map;
          },
          () => undefined,
        ),
        ...located.map(async ({ focus, towns }) => {
          gathered.hourly.set(
            focus.id,
            await timingStage('weather.hourly', () => hourlyOf([focus, ...towns], now, budget())).catch(() => null),
          );
        }),
      ]);
    };
    const gathering = gather();
    gathering.catch(() => undefined);
    await within(gathering, BOARD_READ_BUDGET_MS, undefined);
    const places = gathered.places ?? uniqueById(registeredAreas().map(registeredOnly));
    const current = new Map(gathered.current);
    const hourly = new Map(gathered.hourly);
    const readCurrent = (id: string): PanelPlace['current'] => {
      const value = current.get(id);
      return value && value.temperatureC !== null && Number.isFinite(value.temperatureC)
        ? { temperatureC: value.temperatureC, code: value.code, isDay: value.isDay }
        : null;
    };
    const readTown = (focusId: string, id: string): PanelPlace['current'] => {
      const series = hourly.get(focusId)?.places[id];
      const t = series?.temperatureC[0];
      const code = series?.code[0];
      return t === null || t === undefined || code === null || code === undefined
        ? null
        : { temperatureC: t, code, isDay: series?.isDay[0] ?? true };
    };
    const focusPanels = await Promise.all(
      places.map(async ({ area, focus, towns }): Promise<PanelFocusPlace> => {
        const fresh = readFreshWeatherAlertAreaState(area.agent_group_id, area.area_name, now)?.state.alerts ?? [];
        const warnings: PanelWarning[] = [];
        for (const alert of fresh) {
          const coverage = alert.geometry ? 'full' : registeredAreaWarningCoverage(alert, area.area_name);
          if (coverage === 'excluded') continue;
          const warning = panelWarning(alert, area, coverage === 'partial');
          if (warning.expiresAt !== null && Date.parse(warning.expiresAt) <= now) continue;
          warnings.push(warning);
        }
        const townPanels = towns.map((town): PanelPlace => {
          const covering = fresh.filter((alert) => coversWeatherPlace(alert, town) === 'covered');
          return {
            id: town.id,
            name: town.name,
            latitude: town.latitude,
            longitude: town.longitude,
            focus: false,
            current: readTown(focus.id, town.id),
            warnings: covering.map((alert) => panelWarning(alert, area, false)),
          };
        });
        const timeZone = area.time_zone ?? (area.provider === 'china-weather' ? 'Asia/Shanghai' : 'UTC');
        const date = weatherForecastDate(new Date(now).toISOString(), timeZone);
        const today = await timingStage('weather.daynight', () =>
          within(periodsOf(focus, date, timeZone, now), PERIODS_WAIT_MS, null),
        ).catch(() => null);
        return {
          id: focus.id,
          name: shortWeatherPlaceName(focus.name),
          latitude: focus.latitude,
          longitude: focus.longitude,
          focus: true,
          current: readCurrent(focus.id),
          warnings,
          timeZone,
          today: today ?? [],
          digestLines: digestLinesOf(area, date),
          towns: townPanels,
        };
      }),
    );
    const groups: PanelGroup[] = clusterPlaces(focusPanels)
      .map((members) => ({
        members,
        bounds: fittedBounds(members.flatMap((m) => [m, ...m.towns])),
      }))
      .sort((a, b) => a.members[0].name.localeCompare(b.members[0].name))
      .map(({ members, bounds }, index) => ({ id: `g${index + 1}`, bounds, places: members }));
    return { generatedAt: new Date(now).toISOString(), mapboxToken: tokenOf() ?? null, groups };
  }

  async function forecast(location: string, now: number) {
    const budget = budgetClock();
    const place = (await resolvePlaces()).find((r) => r.focus.id === location);
    if (!place) return null;
    const data = await hourlyOf([place.focus, ...place.towns], now, budget());
    return { location, ...data };
  }

  async function outlook(location: string, now: number): Promise<WeatherOutlook | null> {
    const budget = budgetClock();
    const place = (await resolvePlaces()).find((r) => r.focus.id === location);
    if (!place) return null;
    const timeZone = place.area.time_zone ?? (place.area.provider === 'china-weather' ? 'Asia/Shanghai' : 'UTC');
    const [days, periods, nowcast, air] = await Promise.all([
      daysOf(place.focus, timeZone, now, budget()).catch(() => null),
      hourlyOf([place.focus], now, budget())
        .then((data) => {
          const series = data.places[place.focus.id];
          if (!series?.precipitationMm || !series.precipitationProbability) return null;
          return rainPeriods(data.hours, series.precipitationMm, series.precipitationProbability, now, timeZone).map(
            (period) => ({
              key: period.key,
              precipitationMm: period.precipitationMm,
              maxProbability: period.maxProbability,
            }),
          );
        })
        .catch(() => null),
      nowcastOf(place.focus, now, budget()).catch(() => null),
      airOf(place.focus, timeZone, now, budget()).catch(() => null),
    ]);
    return { location, generatedAt: new Date(now).toISOString(), timeZone, days, periods, nowcast, air };
  }

  function history(days: number, now: number) {
    const since = new Date(now - days * DAY_MS).toISOString();
    const rows = getDb()
      .prepare(
        `SELECT s.name AS place, a.headline, a.type, a.level, a.source_url AS url,
                MIN(sa.first_seen_at) AS startedAt,
                CASE WHEN SUM(sa.ended_at IS NULL) > 0 THEN NULL ELSE MAX(sa.ended_at) END AS endedAt,
                CASE WHEN SUM(sa.ended_at IS NULL) > 0 THEN NULL ELSE MAX(sa.end_reason) END AS endReason
           FROM weather_subscription_alerts sa
           JOIN weather_alerts a ON a.id = sa.alert_id
           JOIN weather_subscriptions s ON s.id = sa.subscription_id
          WHERE sa.first_seen_at >= ? OR sa.ended_at IS NULL OR sa.ended_at >= ?
          GROUP BY s.name, sa.alert_id
          ORDER BY startedAt DESC
          LIMIT 200`,
      )
      .all(since, since) as WeatherHistoryRow[];
    return { days, alerts: rows satisfies WeatherHistoryRow[] };
  }

  return {
    name: 'weather-alerts',
    pathPrefix: WEATHER_BOARD_PREFIX,
    endpoints: [
      {
        method: 'GET',
        path: '/api/runtime-board/weather-alerts/overview',
        access: 'read',
        purpose: 'Places, groups and active warnings for the map.',
        response: 'WeatherOverview (shared/contracts/shared/weather-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/weather-alerts/forecast',
        access: 'read',
        purpose: 'Hourly forecast of one place.',
        request: 'location (required)',
        response: 'WeatherForecast (shared/contracts/shared/weather-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/weather-alerts/outlook',
        access: 'read',
        purpose: 'Seven days, the rest of today, nowcast and air of one place.',
        request: 'location (required)',
        response: 'WeatherOutlook (shared/contracts/shared/weather-wire.ts)',
      },
      {
        method: 'GET',
        path: '/api/runtime-board/weather-alerts/alerts/history',
        access: 'read',
        purpose: 'Past alerts.',
        request: 'days (1-30, default 7)',
        response: 'WeatherHistory (shared/contracts/shared/weather-wire.ts)',
      },
    ],
    async handle(method, pathname, req, res) {
      if (!pathname.startsWith(WEATHER_BOARD_PREFIX)) return false;
      if (method !== 'GET') {
        endJson(res, 405, { error: 'method-not-allowed' });
        return true;
      }
      const url = new URL(req.url ?? pathname, 'http://board.invalid');
      const now = nowOf();
      switch (pathname.slice(WEATHER_BOARD_PREFIX.length)) {
        case 'overview':
          endJson(res, 200, await overview(now));
          return true;
        case 'forecast': {
          const location = url.searchParams.get('location');
          if (!location) break;
          const body = await forecast(location, now);
          if (!body) {
            endJson(res, 404, { error: 'unknown-location' });
            return true;
          }
          endJson(res, 200, body);
          return true;
        }
        case 'outlook': {
          const location = url.searchParams.get('location');
          if (!location) break;
          const body = await outlook(location, now);
          if (!body) {
            endJson(res, 404, { error: 'unknown-location' });
            return true;
          }
          endJson(res, 200, body);
          return true;
        }
        case 'alerts/history': {
          const raw = url.searchParams.get('days');
          const days = raw === null || raw === '' ? 7 : Number(raw);
          if (!Number.isInteger(days) || days < 1 || days > MAX_HISTORY_DAYS) break;
          endJson(res, 200, history(days, now));
          return true;
        }
        default:
          endJson(res, 404, { error: 'not-found' });
          return true;
      }
      endJson(res, 400, { error: 'invalid-request' });
      return true;
    },
  };
}
