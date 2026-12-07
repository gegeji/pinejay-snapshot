import { instrumentedFetchJson } from '../../shared/util/instrumented-fetch.js';
import { ProductError } from '../../shared/i18n/product-errors.js';
import { weatherMapRuntime } from './map-runtime.js';
import {
  gcj02ToWgs84,
  wgs84ToGcj02Local,
  haversineMetres,
  type Gcj02Coord,
  type Wgs84Coord,
} from '../geo/coordinates.js';
import { cachedWeatherData, GEOGRAPHY_TTL_MS, GEOGRAPHY_USABLE_STALE_MS } from './map-cache.js';
import { parseWeatherProviderConfig } from './provider-config.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherMapPlace, WeatherNeighborhood } from './map-types.js';
import { getGlobalWeatherPlaces, mergeWeatherPlaces } from './map-global-geography.js';
import { shortWeatherPlaceName, warningNamedPlaceQueries } from './map-coverage.js';

interface DistrictNode {
  name: string;
  adcode: string;
  level: string;
  polyline?: string;
  districts: DistrictNode[];
}
interface GeoResult {
  formatted_address: string;
  province: string;
  city: string;
  district: string;
  level: string;
  location: string;
}
export interface GeographyDeps {
  fetchHttp?: typeof fetch;
  cacheRoot?: string;
  amapKey?: string;
}

let requestTail: Promise<unknown> = Promise.resolve();
async function amapRequest(
  route: string,
  params: Record<string, string>,
  deps: GeographyDeps,
): Promise<Record<string, unknown>> {
  const key = deps.amapKey ?? weatherMapRuntime().amapKey;
  if (!key) throw new Error('Weather geography requires the configured Amap key');
  const execute = async () => {
    const url = new URL(`https://restapi.amap.com/v3/${route}`);
    url.searchParams.set('key', key);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    const body = await instrumentedFetchJson(url, {
      source: 'amap-geography',
      label: 'Weather geography',
      timeoutMs: 8_000,
      circuitBreaker: true,
      fetchImpl: deps.fetchHttp,
    });
    const reply: Record<string, unknown> =
      typeof body === 'object' && body !== null && !Array.isArray(body) ? { ...body } : {};
    if (reply.status !== '1') throw new Error(`Weather geography rejected request: ${String(reply.info)}`);
    return reply;
  };
  const result = requestTail.then(execute, execute);
  requestTail = result.then(
    () => new Promise((resolve) => setTimeout(resolve, 400)),
    () => new Promise((resolve) => setTimeout(resolve, 400)),
  );
  return result;
}

async function districtData(id: string, subdistrict: string, deps: GeographyDeps): Promise<DistrictNode> {
  return cachedWeatherData(
    `amap-district-v1:${id}:${subdistrict}`,
    GEOGRAPHY_TTL_MS,
    async () => {
      const data = await amapRequest('config/district', { keywords: id, subdistrict, extensions: 'all' }, deps);
      const node = (data.districts as DistrictNode[] | undefined)?.[0];
      if (!node || !Array.isArray(node.districts)) throw new Error(`Missing administrative data for ${id}`);
      return node;
    },
    { root: deps.cacheRoot, staleOnError: true },
  );
}

async function geocode(fullName: string, deps: GeographyDeps): Promise<GeoResult[]> {
  return cachedWeatherData(
    `amap-geocode-v1:${fullName}`,
    GEOGRAPHY_TTL_MS,
    async () => {
      const data = await amapRequest('geocode/geo', { address: fullName }, deps);
      if (!Array.isArray(data.geocodes)) throw new Error(`Missing locator for ${fullName}`);
      return data.geocodes as GeoResult[];
    },
    { root: deps.cacheRoot, staleOnError: true },
  );
}

function wgs84(location: string): { longitude: number; latitude: number } {
  const [longitude, latitude] = location.split(',').map(Number);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new Error('Invalid geography coordinates');
  return gcj02ToWgs84({ longitude, latitude } as Gcj02Coord);
}

export function administrativeBoundsIntersect(
  polyline: string | undefined,
  focus: { latitude: number; longitude: number },
  radiusKm: number,
): boolean {
  if (!polyline) return true;
  const points = polyline
    .split(/[;|]/)
    .map((s) => s.split(',').map(Number))
    .filter((p) => p.length === 2 && p.every(Number.isFinite));
  if (!points.length) return true;
  const center = wgs84ToGcj02Local(focus as Wgs84Coord);
  const dy = (radiusKm + 1) / 110;
  const dx = dy / Math.cos((focus.latitude * Math.PI) / 180);
  return (
    Math.max(...points.map((p) => p[0])) >= center.longitude - dx &&
    Math.min(...points.map((p) => p[0])) <= center.longitude + dx &&
    Math.max(...points.map((p) => p[1])) >= center.latitude - dy &&
    Math.min(...points.map((p) => p[1])) <= center.latitude + dy
  );
}

export function distanceBetweenPlaces(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  return haversineMetres(a as Wgs84Coord, b as Wgs84Coord) / 1000;
}

export async function locateWeatherAdministrativeArea(
  fullName: string,
  deps: GeographyDeps = {},
): Promise<WeatherMapPlace> {
  const rows = await geocode(fullName, deps);
  const row = rows.find((g) => g.formatted_address.replace(/区区/g, '区').startsWith(fullName));
  if (!row)
    throw new ProductError(
      'weather_map_locator_missing',
      {},
      { cause: new Error(`No verified administrative locator for ${fullName}`) },
    );
  return {
    id: `warning:${fullName}`,
    name: shortWeatherPlaceName(fullName),
    fullName,
    ...wgs84(row.location),
    source: 'Amap administrative geocode, WGS-84',
  };
}

export async function resolveWarningPlaceIdentity(
  place: WeatherMapPlace,
  alerts: readonly NormalizedWeatherAlert[],
  deps: GeographyDeps = {},
): Promise<WeatherMapPlace> {
  if (place.fullName !== place.name || !place.id.startsWith('osm:')) return place;
  const queries = [...new Set(alerts.flatMap((alert) => warningNamedPlaceQueries(alert, place.name)))];
  for (const query of queries) {
    const rows = await geocode(query, deps).catch(() => []);
    for (const row of rows) {
      if (row.level !== '乡镇' || !row.province || !row.city || !row.district) continue;
      const fullName = row.province + row.city + row.district + place.name;
      if (!row.formatted_address.replace(/区区/g, '区').startsWith(query)) continue;
      if (distanceBetweenPlaces(place, wgs84(row.location)) > 1) continue;
      return { ...place, fullName, province: row.province, city: row.city, district: row.district };
    }
  }
  return place;
}

export async function getWeatherNeighborhood(
  area: WeatherAlertAreaRow,
  deps: GeographyDeps = {},
): Promise<WeatherNeighborhood> {
  const radius = parseWeatherProviderConfig(area).nearbyRadiusKm ?? 35;
  if (area.provider !== 'china-weather') {
    if (area.latitude === null || area.longitude === null)
      throw new ProductError(
        'weather_map_locator_missing',
        {},
        { cause: new Error(`No verified map coordinate for ${area.area_name}`) },
      );
    const focus: WeatherMapPlace = {
      id: area.area_name,
      name: area.area_name,
      fullName: area.area_name,
      latitude: area.latitude,
      longitude: area.longitude,
      focus: true,
      source: 'registered-weather-location',
    };
    return {
      focus,
      places: mergeWeatherPlaces(focus, [await getGlobalWeatherPlaces(focus, radius, deps)]),
      unresolved: [],
    };
  }
  const mainland = await cachedWeatherData(
    `weather-neighborhood-v2:${area.area_name}:${area.latitude}:${area.longitude}:${radius}`,
    GEOGRAPHY_TTL_MS,
    async () => {
      const locations = await geocode(area.area_name, deps);
      const exact = locations.find((g) => g.formatted_address.replace(/区区/g, '区').startsWith(area.area_name));
      if (!exact?.province || !exact.city)
        throw new ProductError(
          'weather_map_locator_missing',
          {},
          { cause: new Error(`No verified administrative identity for ${area.area_name}`) },
        );
      const coordinates =
        area.latitude !== null && area.longitude !== null
          ? { latitude: area.latitude, longitude: area.longitude }
          : wgs84(exact.location);
      const focus: WeatherMapPlace = {
        id: area.area_name,
        fullName: area.area_name,
        name: shortWeatherPlaceName(area.area_name),
        ...coordinates,
        province: exact.province,
        city: exact.city,
        district: exact.district || undefined,
        focus: true,
        source: 'registered location and Amap administrative identity',
      };
      const province = await districtData(exact.province, '1', deps);
      const candidates: Array<{ province: string; city: string; district?: string; name: string }> = [];
      for (const city of province.districts) {
        const cityData = await districtData(city.adcode, '1', deps);
        if (!administrativeBoundsIntersect(cityData.polyline, focus, radius)) continue;
        for (const district of cityData.districts) {
          if (district.level === 'street') {
            candidates.push({ province: exact.province, city: cityData.name, name: district.name });
            continue;
          }
          const details = await districtData(district.adcode, '1', deps);
          if (!administrativeBoundsIntersect(details.polyline, focus, radius)) continue;
          for (const town of details.districts)
            if (town.level === 'street')
              candidates.push({
                province: exact.province,
                city: cityData.name,
                district: details.name,
                name: town.name,
              });
        }
      }
      const places: WeatherMapPlace[] = [focus];
      const unresolved: string[] = [];
      for (const town of candidates) {
        const fullName = `${town.province}${town.city}${town.district ?? ''}${town.name}`;
        const rows = await geocode(fullName, deps);
        const match = rows.find(
          (g) =>
            g.city === town.city &&
            (!town.district || g.district === town.district) &&
            g.formatted_address.replace(/区区/g, '区').startsWith(fullName) &&
            g.level === '乡镇',
        );
        if (!match) {
          unresolved.push(fullName);
          continue;
        }
        const point = wgs84(match.location);
        if (distanceBetweenPlaces(focus, point) <= radius)
          places.push({ id: fullName, fullName, ...town, ...point, source: 'Amap township geocode, WGS-84' });
      }
      return { focus, places, unresolved };
    },
    { root: deps.cacheRoot, staleOnError: true, usableStaleMs: GEOGRAPHY_USABLE_STALE_MS },
  );
  mainland.focus.name = shortWeatherPlaceName(area.area_name);
  const global = await getGlobalWeatherPlaces(mainland.focus, radius, deps);
  return { ...mainland, places: mergeWeatherPlaces(mainland.focus, [mainland.places, global]) };
}
