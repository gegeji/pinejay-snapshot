import { cachedWeatherData, GEOGRAPHY_TTL_MS, GEOGRAPHY_USABLE_STALE_MS } from './map-cache.js';
import { haversineMetres, type Wgs84Coord } from '../geo/coordinates.js';
import type { WeatherMapPlace } from './map-types.js';

interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

export interface GlobalGeographyDeps {
  fetchHttp?: typeof fetch;
  cacheRoot?: string;
}

const ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
function divisionType(tags: Record<string, string>): string | null {
  const name = tags.name ?? '';
  if (/社区$|社區$|村委会$|居委会$/.test(name)) return null;
  if (/[읍면동]$/.test(name)) return `kr:${name.slice(-1)}`;
  if (/街道$|镇$|鄉$|乡$/.test(name)) return name.endsWith('街道') ? 'subdistrict' : 'township';
  if (/mukim/i.test(name)) return 'mukim';
  if (/Planning Area.*URA/i.test(tags.description ?? '')) return 'planning-area';
  if (tags.boundary === 'administrative') {
    if (tags.admin_level === '8') return 'administrative:8';
    if (tags.place && /^(city|town|suburb)$/.test(tags.place)) return tags.place;
    return null;
  }
  return /^(city|town|suburb)$/.test(tags.place ?? '') ? tags.place : null;
}

const distance = (a: WeatherMapPlace, b: WeatherMapPlace): number =>
  haversineMetres(
    { latitude: a.latitude, longitude: a.longitude } as Wgs84Coord,
    { latitude: b.latitude, longitude: b.longitude } as Wgs84Coord,
  ) / 1000;

function sameLocation(a: WeatherMapPlace, b: WeatherMapPlace): boolean {
  if (a.entityId && b.entityId) return a.entityId === b.entityId;
  const named =
    a.name === b.name ||
    a.aliases?.some((alias) => b.aliases?.includes(alias) || alias === b.name) ||
    b.aliases?.includes(a.name);
  const koreanBoundary =
    a.divisionType?.startsWith('kr:') && a.divisionType === b.divisionType && a.coordinateKind !== b.coordinateKind;
  return !!named && distance(a, b) < (koreanBoundary || a.focus || b.focus ? 8 : 0.35);
}

export function parseGlobalWeatherPlaces(raw: unknown, focus: WeatherMapPlace, radiusKm: number): WeatherMapPlace[] {
  const response = raw as { elements?: OsmElement[]; remark?: string };
  if (!response || !Array.isArray(response.elements) || response.remark)
    throw new Error(`Incomplete weather geography response${response?.remark ? `: ${response.remark}` : ''}`);
  const candidates: WeatherMapPlace[] = [];
  const elements = [...response.elements].sort((a, b) => Number(a.type !== 'node') - Number(b.type !== 'node'));
  for (const element of elements) {
    const tags = element.tags ?? {};
    const kind = divisionType(tags);
    const translated = tags['name:zh-Hans'] || tags['name:zh'];
    const koreanSuffix = kind === 'kr:읍' ? '邑' : kind === 'kr:면' ? '面' : kind === 'kr:동' ? '洞' : undefined;
    const name =
      koreanSuffix && !translated?.endsWith(koreanSuffix) ? tags.name : translated || tags.short_name || tags.name;
    const latitude = element.lat ?? element.center?.lat;
    const longitude = element.lon ?? element.center?.lon;
    if (
      !kind ||
      !name ||
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude)
    )
      continue;
    const aliases = [
      ...new Set(
        [tags.name, tags['name:en'], tags['name:zh'], tags['name:zh-Hans'], tags['name:ko']].filter(
          (x): x is string => !!x,
        ),
      ),
    ];
    const place: WeatherMapPlace = {
      id: `osm:${element.type}:${element.id}`,
      name,
      fullName: tags.name || name,
      latitude,
      longitude,
      divisionType: kind,
      adminLevel: tags.admin_level,
      aliases,
      source: `https://www.openstreetmap.org/${element.type}/${element.id}`,
      coordinateKind: element.type === 'node' ? 'place-node' : 'boundary-box-center',
      entityId: tags.wikidata,
    };
    if (distance(focus, place) > radiusKm) continue;
    const duplicate = candidates.find((p) => sameLocation(p, place));
    if (!duplicate) candidates.push(place);
    else if (element.type === 'relation') {
      duplicate.adminLevel ??= place.adminLevel;
      duplicate.boundarySource = place.source;
      if (place.divisionType?.startsWith('kr:') || place.divisionType === 'mukim')
        duplicate.divisionType = place.divisionType;
    }
  }
  return candidates;
}

export function mergeWeatherPlaces(focus: WeatherMapPlace, lists: readonly WeatherMapPlace[][]): WeatherMapPlace[] {
  const places = [focus];
  const primary = lists.flat().filter((p) => p.province && p.city && !p.focus);
  for (const candidate of lists.flat()) {
    if (candidate.id === focus.id) continue;
    const official = primary.filter((p) => p.name === candidate.name || candidate.aliases?.includes(p.name));
    const same =
      places.some((p) => sameLocation(p, candidate)) ||
      (candidate.id.startsWith('osm:') && official.length === 1 && distance(official[0], candidate) < 8);
    if (!same) places.push(candidate);
  }
  return places;
}

let requestTail: Promise<unknown> = Promise.resolve();
export async function getGlobalWeatherPlaces(
  focus: WeatherMapPlace,
  radiusKm: number,
  deps: GlobalGeographyDeps = {},
): Promise<WeatherMapPlace[]> {
  const raw = await cachedWeatherData(
    `weather-osm-v1:${focus.latitude}:${focus.longitude}:${radiusKm}`,
    GEOGRAPHY_TTL_MS,
    async () => {
      const dy = radiusKm / 110;
      const dx = dy / Math.max(0.1, Math.cos((focus.latitude * Math.PI) / 180));
      const box = [focus.latitude - dy, focus.longitude - dx, focus.latitude + dy, focus.longitude + dx].join(',');
      const query = `[out:json][timeout:20];(node(${box})[place~"^(city|town|suburb)$"];rel(${box})[boundary=administrative][admin_level=8];rel(${box})[boundary=administrative][name~"읍$|면$|동$|[Mm]ukim"];);out center tags;`;
      const execute = async () => {
        let error: unknown;
        for (const endpoint of ENDPOINTS) {
          try {
            const response = await (deps.fetchHttp ?? fetch)(endpoint, {
              method: 'POST',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                'user-agent': 'NanoClawWeather/1.0 (personal cached neighborhood maps)',
              },
              body: new URLSearchParams({ data: query }),
              signal: AbortSignal.timeout(30_000),
            });
            if (!response.ok) throw new Error(`Weather geography HTTP ${response.status}`);
            const data: unknown = await response.json();
            parseGlobalWeatherPlaces(data, focus, radiusKm);
            return data;
          } catch (cause) {
            error = cause;
          }
        }
        throw new Error('Global weather geography is unavailable', { cause: error });
      };
      const pending = requestTail.then(execute, execute);
      requestTail = pending.catch(() => undefined);
      return pending;
    },
    { root: deps.cacheRoot, staleOnError: true, usableStaleMs: GEOGRAPHY_USABLE_STALE_MS },
  );
  return parseGlobalWeatherPlaces(raw, focus, radiusKm);
}
