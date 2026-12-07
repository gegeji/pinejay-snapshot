import { ProductError } from '../../shared/i18n/product-errors.js';
import { isWeatherMapLocale, type WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import { weatherMapCopy, weatherWarningBadge } from './map-copy.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { weatherMapRuntime } from './map-runtime.js';
import { weatherHost } from './host.js';
import {
  coversWeatherPlace,
  hasAreaWideScope,
  shortWeatherPlaceName,
  warningCoversRegisteredArea,
  registeredAreaWarningCoverage,
  weatherWarningVariants,
} from './map-coverage.js';
import {
  distanceBetweenPlaces,
  getWeatherNeighborhood,
  locateWeatherAdministrativeArea,
  resolveWarningPlaceIdentity,
} from './map-geography.js';
import { fetchMapCurrentWeather } from './map-weather.js';
import { fetchMapPeriodForecast, weatherForecastDate } from './map-forecast.js';
import { weatherMapCacheRoot, weatherCacheKey } from './map-cache.js';
import { parseWeatherProviderConfig } from './provider-config.js';
import { weatherAlertCapability } from './provider-registry.js';
import type {
  RenderedWeatherMap,
  WeatherMapDailyPeriods,
  WeatherMapInput,
  WeatherMapPlace,
  WeatherMapSnapshot,
} from './map-types.js';

const assetDir = fileURLToPath(new URL('./assets/', import.meta.url));
let renderTail: Promise<unknown> = Promise.resolve();
let lastPruneAt = 0;

export function selectWeatherMapCandidates(
  places: WeatherMapPlace[],
  warnedIds: Set<string>,
  limit = 60,
): WeatherMapPlace[] {
  const selected = places.filter((place) => place.focus || warnedIds.has(place.id));
  const rest = places.filter((place) => !selected.includes(place));
  while (rest.length && selected.length < limit) {
    const named = rest.some((place) => !/^mukim\s+\d+$/i.test(place.name));
    let best = 0,
      score = -1;
    for (let i = 0; i < rest.length; i++) {
      if (named && /^mukim\s+\d+$/i.test(rest[i].name)) continue;
      const candidateScore = selected.length
        ? Math.min(...selected.map((place) => distanceBetweenPlaces(place, rest[i])))
        : 1;
      if (candidateScore > score) {
        score = candidateScore;
        best = i;
      }
    }
    selected.push(rest.splice(best, 1)[0]);
  }
  return selected;
}

async function pruneImages(root: string): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < 60 * 60_000) return;
  lastPruneAt = now;
  for (const name of await fs.readdir(root)) {
    if (!/^[a-f0-9]{64}\.(png|json)$/.test(name)) continue;
    const file = path.join(root, name);
    if (now - (await fs.stat(file)).mtimeMs > 7 * 24 * 60 * 60_000) await fs.unlink(file);
  }
}

export async function buildWeatherMapSnapshot(input: WeatherMapInput): Promise<WeatherMapSnapshot> {
  const mode = input.mode ?? 'current';
  const timeZone =
    input.area.time_zone ??
    input.forecast?.timeZone ??
    (input.area.provider === 'china-weather' ? 'Asia/Shanghai' : 'UTC');
  const forecastDate =
    mode === 'daily' ? (input.forecastDate ?? weatherForecastDate(input.observedAt, timeZone)) : undefined;
  const observedAt = Date.parse(input.observedAt);
  const alerts = input.alerts.filter((alert) => {
    if (
      alert.sourceProvider === 'qweather' &&
      registeredAreaWarningCoverage(alert, input.area.area_name) === 'excluded'
    )
      return false;
    const parseTime = (value: string | null | undefined) => {
      const unzonedChinaTime =
        (alert.sourceProvider ?? input.area.provider) === 'china-weather' &&
        /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value ?? '');
      return Date.parse(unzonedChinaTime ? value!.replace(' ', 'T') + '+08:00' : (value ?? ''));
    };
    const starts = parseTime(alert.sourceTimes?.effective);
    const ends = [alert.sourceTimes?.ends, alert.expiresAt].map(parseTime);
    return (
      !(Number.isFinite(starts) && starts > observedAt) &&
      !ends.some((end) => Number.isFinite(end) && end <= observedAt)
    );
  });
  const weatherRisks = alerts.flatMap(weatherWarningVariants);
  const neighborhood = await getWeatherNeighborhood(input.area);
  const places =
    input.area.provider === 'china-weather'
      ? await Promise.all(neighborhood.places.map((place) => resolveWarningPlaceIdentity(place, weatherRisks)))
      : [...neighborhood.places];
  const assignments = new Map(places.map((p) => [p.id, [] as WeatherMapSnapshot['alerts']]));
  for (const alert of alerts) {
    if (alert.geometry) {
      if (coversWeatherPlace(alert, neighborhood.focus) === 'covered')
        assignments.get(neighborhood.focus.id)!.push(alert);
      else
        for (const place of places)
          if (coversWeatherPlace(alert, place) === 'covered') assignments.get(place.id)!.push(alert);
      continue;
    }
    if (hasAreaWideScope(alert) && warningCoversRegisteredArea(alert, input.area.area_name)) {
      assignments.get(neighborhood.focus.id)!.push(alert);
      continue;
    }
    const matches = places.filter((p) => !p.focus && coversWeatherPlace(alert, p) === 'covered');
    if (matches.length) {
      for (const p of matches) assignments.get(p.id)!.push(alert);
      continue;
    }
    let target: WeatherMapPlace;
    if (alert.areaName === input.area.area_name) target = neighborhood.focus;
    else if (
      input.area.provider === 'china-weather' ||
      (typeof alert.latitude === 'number' && typeof alert.longitude === 'number')
    ) {
      target =
        input.area.provider === 'china-weather'
          ? await locateWeatherAdministrativeArea(alert.areaName)
          : {
              id: `warning:${alert.areaName}`,
              name: shortWeatherPlaceName(alert.areaName),
              fullName: alert.areaName,
              latitude: alert.latitude!,
              longitude: alert.longitude!,
              source: alert.sourceUrl,
            };
      if (!assignments.has(target.id)) {
        places.push(target);
        assignments.set(target.id, []);
      }
    } else
      throw new ProductError(
        'weather_map_locator_missing',
        {},
        { cause: new Error(`No verified warning locator for ${alert.areaName}`) },
      );
    assignments.get(target.id)!.push(alert);
  }
  const focusAlerts = assignments.get(neighborhood.focus.id)!;
  for (const alert of alerts) {
    const applies = alert.geometry
      ? coversWeatherPlace(alert, neighborhood.focus) === 'covered'
      : warningCoversRegisteredArea(alert, input.area.area_name);
    if (applies && !focusAlerts.includes(alert)) focusAlerts.push(alert);
  }
  const displayPlaces = selectWeatherMapCandidates(
    places,
    new Set([...assignments].filter(([, alerts]) => alerts.length).map(([id]) => id)),
    mode === 'daily' ? 24 : 60,
  );
  const periods = mode === 'daily' ? await fetchMapPeriodForecast(displayPlaces, forecastDate!, timeZone) : undefined;
  const weather = mode === 'current' ? await fetchMapCurrentWeather(displayPlaces).catch(() => new Map()) : undefined;
  if (
    mode === 'current' &&
    ![...(weather?.values() ?? [])].some((value) => Number.isFinite(value.temperatureC)) &&
    alerts.length === 0
  )
    throw new ProductError('weather_map_no_data', {});
  return {
    schemaVersion: 1,
    templateVersion: 'weather-map-v2',
    mode,
    forecastDate,
    ...(mode === 'daily' ? { forecastProvider: 'qweather' as const } : {}),
    provider: input.area.provider,
    alertCapability: weatherAlertCapability(input.area.provider),
    focus: neighborhood.focus,
    radiusKm: parseWeatherProviderConfig(input.area).nearbyRadiusKm ?? 35,
    observedAt: input.observedAt,
    timeZone,
    forecast: input.forecast,
    places: displayPlaces.map((p) => {
      const weatherAlerts = weatherRisks.flatMap((alert) => {
        const coverage =
          p.focus && !alert.geometry ? registeredAreaWarningCoverage(alert, p.fullName) : coversWeatherPlace(alert, p);
        if (coverage === 'partial') return [{ ...alert, partial: true }];
        if (coverage === 'full' || coverage === 'covered') return [alert];
        if (coverage === 'unknown' && assignments.get(p.id)?.includes(alert)) return [alert];
        return [];
      });
      return {
        ...p,
        alerts: assignments.get(p.id)!,
        ...(periods
          ? { periods: periods.get(p.id)! }
          : {
              weatherAlerts,
              weather: weather?.get(p.id) ?? { temperatureC: null, code: -1, time: input.observedAt, isDay: true },
            }),
      };
    }),
    alerts: [...alerts],
    unresolved: neighborhood.unresolved,
  };
}

const safeJson = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
export function weatherMapHtml(
  template: string,
  visuals: string,
  snapshot: WeatherMapSnapshot,
  publicToken: string,
  locale: WeatherMapLocale = 'zh-CN',
): string {
  const copy = weatherMapCopy(locale, snapshot.focus.name);
  const badges = Object.fromEntries(
    snapshot.places.map((p) => [
      p.id,
      p.alerts.map((a) => weatherWarningBadge([a.type, a.level].filter(Boolean).join(' '), locale)),
    ]),
  );
  const inlineVisuals = visuals
    .replace(/^import weatherMapResources.*$/m, '')
    .replace(/const defaultWeatherCopy = .*?;/, () => 'const defaultWeatherCopy = ' + safeJson(copy) + ';')
    .replace(/\bexport /g, '');
  const slots: Record<string, string> = {
    '/* WEATHER_VISUALS */': inlineVisuals,
    WEATHER_COPY: safeJson(copy),
    WEATHER_BADGES: safeJson(badges),
    WEATHER_LOCALE: locale,
    WEATHER_SNAPSHOT: safeJson(snapshot),
    WEATHER_MAPBOX_TOKEN: safeJson(publicToken),
  };
  return template.replace(
    /\/\* WEATHER_VISUALS \*\/|WEATHER_COPY|WEATHER_BADGES|WEATHER_LOCALE|WEATHER_SNAPSHOT|WEATHER_MAPBOX_TOKEN/g,
    (slot) => slots[slot],
  );
}

function drawnDailyPeriods(snapshot: WeatherMapSnapshot): WeatherMapDailyPeriods | undefined {
  const periods = snapshot.places.find((p) => p.focus)?.periods;
  if (snapshot.mode !== 'daily' || !snapshot.forecastDate || !periods) return undefined;
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: snapshot.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return {
    forecastDate: snapshot.forecastDate,
    timeZone: snapshot.timeZone,
    periods: periods.map((p) => ({
      key: p.key,
      start: local.format(new Date(p.startAt)),
      end: local.format(new Date(p.endAt)),
    })),
  };
}

export async function renderWeatherMap(input: WeatherMapInput): Promise<RenderedWeatherMap> {
  const locale = input.locale ?? 'zh-CN';
  if (!isWeatherMapLocale(locale)) throw new ProductError('weather_map_locale_invalid', {});
  const snapshot = await buildWeatherMapSnapshot(input);
  const [template, visuals] = await Promise.all([
    fs.readFile(path.join(assetDir, 'map.html'), 'utf8'),
    fs.readFile(path.join(assetDir, 'visuals.mjs'), 'utf8'),
  ]);
  const copy = weatherMapCopy(locale, snapshot.focus.name);
  const key = weatherCacheKey({ template, visuals, snapshot, locale, copy });
  const root = path.join(weatherMapCacheRoot(), 'images');
  const file = path.join(root, `${key}.png`);
  const daily = drawnDailyPeriods(snapshot);
  const result = (bytes: Buffer, cached: boolean): RenderedWeatherMap => ({
    bytes,
    locale,
    cached,
    cacheKey: key,
    filename: `weather-${key.slice(0, 12)}.png`,
    observedAt: input.observedAt,
    ...(daily ? { daily } : {}),
  });
  try {
    return result(await fs.readFile(file), true);
  } catch {}
  const job = async () => {
    try {
      return result(await fs.readFile(file), true);
    } catch {}
    const runtime = weatherMapRuntime();
    const token = runtime.mapboxPublicToken;
    if (!token) throw new ProductError('weather_map_token_missing', {});
    const html = weatherMapHtml(template, visuals, snapshot, token, locale);
    const bytes = await retryWeatherRasterization(() =>
      weatherHost().render.rasterize(
        { html },
        { viewportWidth: 900, navigationTimeoutMs: 30_000, renderReadyTimeoutMs: 45_000 },
      ),
    ).catch((error) => {
      if (error instanceof ProductError) throw error;
      throw new ProductError('weather_map_render_failed', {}, { cause: error });
    });
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(`${file}.tmp`, bytes);
    await fs.rename(`${file}.tmp`, file);
    await fs.writeFile(path.join(root, `${key}.json`), JSON.stringify(snapshot));
    await pruneImages(root).catch(() => undefined);
    return result(bytes, false);
  };
  const pending = renderTail.then(job, job);
  renderTail = pending.catch(() => undefined);
  return pending;
}

export async function renderWeatherDigestImage(
  html: string,
  locale: WeatherMapLocale,
  observedAt: string,
): Promise<RenderedWeatherMap> {
  const key = weatherCacheKey({ digest: html });
  const root = path.join(weatherMapCacheRoot(), 'images');
  const file = path.join(root, `${key}.png`);
  const result = (bytes: Buffer, cached: boolean): RenderedWeatherMap => ({
    bytes,
    locale,
    cached,
    cacheKey: key,
    filename: `weather-digest-${key.slice(0, 12)}.png`,
    observedAt,
  });
  const job = async () => {
    try {
      return result(await fs.readFile(file), true);
    } catch {}
    const bytes = await retryWeatherRasterization(() =>
      weatherHost().render.rasterize({ html }, { viewportWidth: 900, navigationTimeoutMs: 30_000 }),
    ).catch((error) => {
      if (error instanceof ProductError) throw error;
      throw new ProductError('weather_map_render_failed', {}, { cause: error });
    });
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(`${file}.tmp`, bytes);
    await fs.rename(`${file}.tmp`, file);
    await pruneImages(root).catch(() => undefined);
    return result(bytes, false);
  };
  const pending = renderTail.then(job, job);
  renderTail = pending.catch(() => undefined);
  return pending;
}

export async function retryWeatherRasterization(render: () => Promise<Buffer>): Promise<Buffer> {
  try {
    return await render();
  } catch (error) {
    if (!(error instanceof Error) || !(error.name === 'TimeoutError' || /net::ERR_/i.test(error.message))) throw error;
    return render();
  }
}

export async function drainWeatherMapRenders(): Promise<void> {
  await renderTail;
}
