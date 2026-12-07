import { selectWeatherMapCandidates } from './map-renderer.js';
import { getWeatherNeighborhood } from './map-geography.js';
import { listWeatherAlertMonitors } from './store.js';
import type { WeatherMapPlace, WeatherNeighborhood } from './map-types.js';
import type { WeatherAlertMonitor, WeatherAlertSubscriptionRow } from './types.js';

export const TOWNS_PER_PLACE = 30;
export const NEIGHBORHOOD_WAIT_MS = 1_500;

export interface PlaceResolverDeps {
  monitors?: () => WeatherAlertMonitor[];
  neighborhood?: (area: WeatherAlertSubscriptionRow) => Promise<WeatherNeighborhood>;
}

export interface Resolved {
  area: WeatherAlertSubscriptionRow;
  focus: WeatherMapPlace;
  towns: WeatherMapPlace[];
}

function withTimeout<T>(job: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Weather neighborhood is still loading')), ms);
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

export function createPlaceResolver(deps: PlaceResolverDeps = {}) {
  const monitors = deps.monitors ?? listWeatherAlertMonitors;
  const neighborhoodOf = deps.neighborhood ?? ((area) => getWeatherNeighborhood(area));
  function registeredAreas(): WeatherAlertSubscriptionRow[] {
    const seen = new Set<string>();
    const areas: WeatherAlertSubscriptionRow[] = [];
    for (const monitor of monitors())
      for (const area of monitor.areas) {
        const key = `${area.area_name}|${area.latitude}|${area.longitude}`;
        if (seen.has(key)) continue;
        seen.add(key);
        areas.push(area);
      }
    return areas;
  }

  function registeredOnly(area: WeatherAlertSubscriptionRow): Resolved | null {
    if (area.latitude === null || area.longitude === null) return null;
    const focus: WeatherMapPlace = {
      id: area.area_name,
      name: area.area_name,
      fullName: area.area_name,
      latitude: area.latitude,
      longitude: area.longitude,
      focus: true,
      source: 'registered-weather-location',
    };
    return { area, focus, towns: [] };
  }

  function uniqueById(resolved: Array<Resolved | null>): Resolved[] {
    const ids = new Set<string>();
    return resolved.filter((r): r is Resolved => {
      if (!r || ids.has(r.focus.id)) return false;
      ids.add(r.focus.id);
      return true;
    });
  }

  async function resolvePlaces(waitMs: number = NEIGHBORHOOD_WAIT_MS): Promise<Resolved[]> {
    const resolved = await Promise.all(
      registeredAreas().map(async (area): Promise<Resolved | null> => {
        try {
          const hood = await withTimeout(neighborhoodOf(area), waitMs);
          const focus = hood.focus;
          const others = hood.places.filter((p) => p.id !== focus.id);
          return {
            area,
            focus,
            towns: selectWeatherMapCandidates([focus, ...others], new Set(), TOWNS_PER_PLACE).filter(
              (p) => p.id !== focus.id,
            ),
          };
          // eslint-disable-next-line no-catch-all/no-catch-all
        } catch {
          return registeredOnly(area);
        }
      }),
    );
    return uniqueById(resolved);
  }
  return { registeredAreas, registeredOnly, uniqueById, resolvePlaces };
}
