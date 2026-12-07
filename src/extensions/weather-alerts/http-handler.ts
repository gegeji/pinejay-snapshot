import { ProductError, productFailure, type EmptyProductErrorCode } from '../../shared/i18n/product-errors.js';
import { isWeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import http from 'node:http';

import { log } from '../../shared/log.js';
import { weatherHost } from './host.js';
import { weatherInstall } from './host-context.js';
import { isWeatherProvider, validateWeatherLocation, weatherAlertCapability } from './provider-registry.js';
import { parseWeatherProviderConfig } from './provider-config.js';
import {
  addWeatherAlertArea,
  addWeatherAlertLocation,
  getWeatherAlertMonitor,
  readFreshWeatherAlertAreaState,
  removeWeatherAlertArea,
  upsertWeatherAlertMonitor,
} from './store.js';
import { fetchDailyForecast } from './sources.js';
import type { WeatherAlertLocationInput } from './types.js';
import { renderWeatherMap } from './map-renderer.js';
import { weatherMapFailureCode } from './map-errors.js';
import { weatherForecastDate } from './map-forecast.js';
import { WEATHER_POLL_MINUTES } from './worker.js';

export const WEATHER_ALERTS_PATH_PREFIX = '/weather-alerts';

export interface WeatherAlertsIdentity {
  agentGroupId: string;
  sessionId: string;
}

export interface WeatherAlertsHttpDeps {
  resolveBearerIdentity: (bearer: string) => WeatherAlertsIdentity | null;
  validateArea?: (areaName: string, stationCode: string) => Promise<void>;
  validateLocation?: (input: WeatherAlertLocationInput) => Promise<WeatherAlertLocationInput>;
  renderMap?: typeof renderWeatherMap;
}

function endJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function endMapFailure(res: http.ServerResponse, status: number, error: string, code: EmptyProductErrorCode): void {
  endJson(res, status, { ok: false, error, failure: productFailure(code, {}) });
}

function bearer(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  return match?.[1]?.trim() || null;
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 32 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function currentSettings(identity: WeatherAlertsIdentity): unknown {
  const monitor = getWeatherAlertMonitor(identity.agentGroupId);
  const delivery = monitor?.session_id
    ? weatherHost().sessions.query.replyRoute(identity.agentGroupId, monitor.session_id)
    : null;
  return {
    enabled: monitor?.enabled === 1,
    agentGroupId: identity.agentGroupId,
    sessionId: monitor ? monitor.session_id : identity.sessionId,
    deliverySessionActive: delivery?.status === 'active' && delivery.route !== null,
    areas: (monitor?.areas ?? []).map((area) => ({
      areaName: area.area_name,
      provider: area.provider,
      alertCapability: weatherAlertCapability(area.provider),
      sourceLocationId: area.source_location_id,
      ...(area.provider === 'china-weather' ? { stationCode: area.source_location_id } : {}),
      ...(area.latitude !== null ? { latitude: area.latitude } : {}),
      ...(area.longitude !== null ? { longitude: area.longitude } : {}),
      ...(area.time_zone ? { timeZone: area.time_zone } : {}),
      providerConfig: parseWeatherProviderConfig(area),
    })),
    pollMinutes: WEATHER_POLL_MINUTES,
    dailyHourLocal: monitor?.daily_hour_local ?? 8,
    prolongedOutageMinutes: monitor?.outage_after_minutes ?? 20,
    lastSuccessAt: monitor?.last_success_at ?? null,
    failureStartedAt: monitor?.failure_started_at ?? null,
    outageNotifiedAt: monitor?.outage_notified_at ?? null,
  };
}

function initialDailyDate(now = new Date(), dailyHour = 8): string | null {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: weatherInstall.get().timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '';
  return Number(value('hour')) >= dailyHour ? `${value('year')}-${value('month')}-${value('day')}` : null;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, deps: WeatherAlertsHttpDeps): Promise<void> {
  const token = bearer(req);
  const identity = token ? deps.resolveBearerIdentity(token) : null;
  if (!identity) {
    endJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === `${WEATHER_ALERTS_PATH_PREFIX}/settings`) {
    endJson(res, 200, { ok: true, settings: currentSettings(identity) });
    return;
  }
  if (req.method === 'POST' && url.pathname === `${WEATHER_ALERTS_PATH_PREFIX}/render-map`) {
    const monitor = getWeatherAlertMonitor(identity.agentGroupId);
    const calling = weatherHost().sessions.query.replyRoute(identity.agentGroupId, identity.sessionId);
    if (!monitor || calling?.status !== 'active') {
      endMapFailure(res, 409, 'No active weather monitor for the calling group', 'weather_map_monitor_missing');
      return;
    }
    const input = (await readBody(req)) as { areaNames?: unknown; mode?: unknown; locale?: unknown };
    if (input && typeof input === 'object' && input.locale !== undefined && !isWeatherMapLocale(input.locale)) {
      endMapFailure(res, 400, 'Invalid weather map locale', 'weather_map_locale_invalid');
      return;
    }
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      (input.mode !== undefined && input.mode !== 'current' && input.mode !== 'daily') ||
      (input.areaNames !== undefined &&
        (!Array.isArray(input.areaNames) ||
          input.areaNames.length > 8 ||
          input.areaNames.some((name) => typeof name !== 'string')))
    ) {
      endMapFailure(
        res,
        400,
        'Use mode current/daily and at most eight registered areaNames',
        'weather_map_arguments_invalid',
      );
      return;
    }
    const names = input.areaNames as string[] | undefined;
    const areas = names?.length ? names.map((name) => monitor.areas.find((a) => a.area_name === name)) : monitor.areas;
    if (areas.some((a) => !a) || areas.length === 0 || areas.length > 8) {
      endMapFailure(res, 400, 'Choose registered weather locations from this group', 'weather_map_area_unknown');
      return;
    }
    const images = [];
    for (const area of areas) {
      const daily = input.mode === 'daily';
      const now = new Date().toISOString();
      const observed = readFreshWeatherAlertAreaState(identity.agentGroupId, area!.area_name);
      const state = observed?.state;
      if (!daily && (!state || Date.now() - Date.parse(state.observedAt) > 30 * 60_000)) {
        endMapFailure(
          res,
          409,
          'Weather observation is not current; monitoring retains the previous state',
          'weather_map_observation_stale',
        );
        return;
      }
      const image = await (deps.renderMap ?? renderWeatherMap)({
        locale: isWeatherMapLocale(input.locale) ? input.locale : 'zh-CN',
        area: area!,
        mode: input.mode === 'daily' ? 'daily' : 'current',
        ...(input.mode === 'daily'
          ? {
              forecastDate: weatherForecastDate(
                now,
                area!.time_zone ?? (area!.provider === 'china-weather' ? 'Asia/Shanghai' : 'UTC'),
              ),
            }
          : {}),
        alerts: daily
          ? state && Date.now() - Date.parse(state.observedAt) <= 30 * 60_000
            ? state.alerts
            : []
          : state!.alerts,
        observedAt: daily ? now : state!.observedAt,
      });
      images.push({
        areaName: area!.area_name,
        locale: image.locale ?? input.locale ?? 'zh-CN',
        filename: image.filename,
        pngBase64: image.bytes.toString('base64'),
        cacheKey: image.cacheKey,
        cached: image.cached,
        observedAt: image.observedAt,
        ...(image.daily ? { daily: image.daily } : {}),
      });
    }
    endJson(res, 200, { ok: true, images });
    return;
  }
  if (req.method !== 'POST' || !url.pathname.startsWith(`${WEATHER_ALERTS_PATH_PREFIX}/areas/`)) {
    endJson(res, 404, { ok: false, error: 'not-found' });
    return;
  }
  const body = await readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    endJson(res, 400, { ok: false, error: 'body-not-object' });
    return;
  }
  const input = body as Record<string, unknown>;
  const areaName = typeof input.areaName === 'string' ? input.areaName.trim() : '';
  if (!areaName || areaName.length > 120) {
    endJson(res, 400, { ok: false, error: 'areaName is required and must be at most 120 characters' });
    return;
  }

  const calling = weatherHost().sessions.query.replyRoute(identity.agentGroupId, identity.sessionId);
  if (calling?.status !== 'active') {
    endJson(res, 409, { ok: false, error: 'calling session is not active' });
    return;
  }
  const replyRoute = calling.route;
  if (!replyRoute?.channelType || !replyRoute.platformId) {
    endJson(res, 409, { ok: false, error: 'weather settings require a channel-backed session' });
    return;
  }

  if (url.pathname === `${WEATHER_ALERTS_PATH_PREFIX}/areas/add`) {
    const provider = input.provider === undefined ? 'china-weather' : input.provider;
    if (!isWeatherProvider(provider)) {
      endJson(res, 400, { ok: false, error: 'unsupported weather provider' });
      return;
    }
    let addLocation: () => void;
    if (provider === 'china-weather') {
      const stationCode = typeof input.stationCode === 'string' ? input.stationCode.trim() : '';
      if (!/^\d{9}$/.test(stationCode)) {
        endJson(res, 400, { ok: false, error: 'stationCode must be a 9-digit China Weather station code' });
        return;
      }
      const latitude = typeof input.latitude === 'number' ? input.latitude : null;
      const longitude = typeof input.longitude === 'number' ? input.longitude : null;
      if ((latitude === null) !== (longitude === null)) {
        endJson(res, 400, { ok: false, error: 'latitude and longitude must be provided together' });
        return;
      }
      if (
        latitude !== null &&
        (!Number.isFinite(latitude) ||
          latitude < -90 ||
          latitude > 90 ||
          !Number.isFinite(longitude!) ||
          longitude! < -180 ||
          longitude! > 180)
      ) {
        endJson(res, 400, { ok: false, error: 'latitude/longitude are outside valid coordinate ranges' });
        return;
      }
      const requestedNearbyRadius = input.nearbyRadiusKm;
      if (
        requestedNearbyRadius !== undefined &&
        (typeof requestedNearbyRadius !== 'number' ||
          !Number.isFinite(requestedNearbyRadius) ||
          requestedNearbyRadius < 1 ||
          requestedNearbyRadius > 100)
      ) {
        endJson(res, 400, { ok: false, error: 'nearbyRadiusKm must be a number from 1 to 100' });
        return;
      }
      if (requestedNearbyRadius !== undefined && latitude === null) {
        endJson(res, 400, { ok: false, error: 'nearbyRadiusKm requires latitude and longitude' });
        return;
      }
      try {
        const validateArea =
          deps.validateArea ??
          (async (name: string, code: string) => {
            await fetchDailyForecast(name, code);
          });
        await validateArea(areaName, stationCode);
      } catch (err) {
        endJson(res, 422, {
          ok: false,
          error: `station-code validation failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      addLocation = () =>
        addWeatherAlertArea(identity.agentGroupId, areaName, stationCode, {
          latitude,
          longitude,
          ...(latitude !== null
            ? { nearbyRadiusKm: typeof requestedNearbyRadius === 'number' ? requestedNearbyRadius : 35 }
            : {}),
        });
    } else {
      const matchTerms = Array.isArray(input.matchTerms)
        ? input.matchTerms.filter((value): value is string => typeof value === 'string')
        : undefined;
      const registration: WeatherAlertLocationInput = {
        areaName,
        provider,
        sourceLocationId: typeof input.sourceLocationId === 'string' ? input.sourceLocationId.trim() : '',
        latitude: typeof input.latitude === 'number' ? input.latitude : null,
        longitude: typeof input.longitude === 'number' ? input.longitude : null,
        providerConfig: {
          ...(matchTerms ? { matchTerms } : {}),
          ...(typeof input.forecastAreaCode === 'string' ? { forecastAreaCode: input.forecastAreaCode } : {}),
          ...(typeof input.geocode === 'string' ? { geocode: input.geocode } : {}),
        },
      };
      if (registration.sourceLocationId.length > 160) {
        endJson(res, 400, { ok: false, error: 'sourceLocationId must be at most 160 characters' });
        return;
      }
      let normalized: WeatherAlertLocationInput;
      try {
        normalized = await (deps.validateLocation ?? validateWeatherLocation)(registration);
      } catch (err) {
        endJson(res, 422, {
          ok: false,
          error: `${provider} validation failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      addLocation = () => addWeatherAlertLocation(identity.agentGroupId, normalized);
    }
    const notifyUserId =
      weatherHost().sessions.query.latestSenderUserId(identity.agentGroupId, identity.sessionId) || null;
    upsertWeatherAlertMonitor({
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      notifyUserId,
      initialDailyDate: initialDailyDate(),
    });
    addLocation();
    endJson(res, 200, { ok: true, settings: currentSettings(identity) });
    return;
  }

  if (url.pathname === `${WEATHER_ALERTS_PATH_PREFIX}/areas/remove`) {
    const removed = removeWeatherAlertArea(identity.agentGroupId, areaName);
    endJson(res, removed > 0 ? 200 : 404, {
      ok: removed > 0,
      ...(removed > 0 ? { settings: currentSettings(identity) } : { error: 'area-not-registered' }),
    });
    return;
  }

  endJson(res, 404, { ok: false, error: 'not-found' });
}

export function createWeatherAlertsHttpHandler(deps: WeatherAlertsHttpDeps): http.RequestListener {
  return (req, res) => {
    void handle(req, res, deps).catch((err) => {
      log.warn('Weather settings request failed', { err });
      if (!res.headersSent)
        endJson(res, 500, {
          ok: false,
          ...(req.method === 'POST' && req.url?.split('?')[0] === `${WEATHER_ALERTS_PATH_PREFIX}/render-map`
            ? { failure: err instanceof ProductError ? err.failure : productFailure('weather_map_render_failed', {}) }
            : {}),
          error:
            req.method === 'POST' && req.url?.split('?')[0] === `${WEATHER_ALERTS_PATH_PREFIX}/render-map`
              ? weatherMapFailureCode(err)
              : 'weather-settings-failed',
        });
      else res.end();
    });
  };
}
