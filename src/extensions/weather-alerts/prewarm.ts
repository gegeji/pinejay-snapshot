import { log } from '../../shared/log.js';
import type { SweepJobContext } from '../../shared/contracts/host-service.js';
import { fetchMapHourlyForecast } from './map-hourly.js';
import { weatherMapRuntime } from './map-runtime.js';
import { fetchMapCurrentWeather } from './map-weather.js';
import { createPlaceResolver, type Resolved } from './place-resolver.js';

export const REFRESH_AHEAD_MS = 3 * 60_000;
export const PLACES_PER_TICK = 4;
export const TICK_BUDGET_MS = 45_000;

export interface WeatherPrewarmDeps {
  resolve?: () => Promise<Resolved[]>;
  current?: typeof fetchMapCurrentWeather;
  hourly?: typeof fetchMapHourlyForecast;
  now?: () => number;
}

export function createWeatherPrewarm(deps: WeatherPrewarmDeps = {}): (context: SweepJobContext) => Promise<void> {
  const resolve = deps.resolve ?? (() => createPlaceResolver().resolvePlaces());
  const currentOf = deps.current ?? fetchMapCurrentWeather;
  const hourlyOf = deps.hourly ?? fetchMapHourlyForecast;
  const nowOf = deps.now ?? Date.now;
  let running = false;
  let cursor = 0;

  const attempt = async (what: string, read: () => Promise<unknown>): Promise<void> => {
    try {
      await read();
      // eslint-disable-next-line no-catch-all/no-catch-all
    } catch (error) {
      log.debug('Weather refresh failed', { what, error: error instanceof Error ? error.message : String(error) });
    }
  };

  return async ({ rehearsal }) => {
    if (rehearsal || running) return;
    running = true;
    try {
      const startedAt = nowOf();
      const places = await resolve();
      if (places.length === 0) return;
      const options = { cacheRoot: weatherMapRuntime().cacheRoot, refreshAheadMs: REFRESH_AHEAD_MS };
      await attempt('current', () =>
        currentOf(
          places.map((p) => p.focus),
          { ...options, now: nowOf() },
        ),
      );
      const turn = Math.min(PLACES_PER_TICK, places.length);
      const start = cursor % places.length;
      let attempted = 0;
      for (let i = 0; i < turn; i++) {
        if (nowOf() - startedAt > TICK_BUDGET_MS) break;
        const { focus, towns } = places[(start + i) % places.length];
        attempted += 1;
        await attempt('hourly', () => hourlyOf([focus, ...towns], { ...options, now: nowOf() }));
      }
      cursor = (start + attempted) % places.length;
    } finally {
      running = false;
    }
  };
}
