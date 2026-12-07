import { alertGeometryContains, parseAlertGeometry } from './alert-geometry.js';
import { getWeatherNeighborhood } from './map-geography.js';
import { parseWeatherProviderConfig } from './provider-config.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const API = 'https://api.weather.gc.ca/collections/weather-alerts/items';
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function parseMscWarnings(raw: unknown, area: WeatherAlertAreaRow, now = new Date()): NormalizedWeatherAlert[] {
  const collection = raw as {
    type?: string;
    features?: Array<{ id?: unknown; properties?: Record<string, unknown>; geometry?: unknown }>;
    numberMatched?: number;
  };
  if (collection?.type !== 'FeatureCollection' || !Array.isArray(collection.features))
    throw new Error('MSC alerts response has no FeatureCollection');
  if (typeof collection.numberMatched === 'number' && collection.numberMatched > collection.features.length)
    throw new Error('MSC alert response is truncated');
  return collection.features.flatMap((feature) => {
    const p = feature.properties;
    if (!p) throw new Error('MSC alert properties missing');
    if (/cancel|ended|expired/i.test(text(p.status_en))) return [];
    const expires = text(p.expiration_datetime);
    if (!Number.isFinite(Date.parse(expires))) throw new Error('MSC alert expiration missing');
    if (Date.parse(expires) <= now.getTime()) return [];
    const id = text(feature.id),
      type = text(p.alert_name_en),
      issued = text(p.publication_datetime);
    if (!id || !type || !Number.isFinite(Date.parse(issued))) throw new Error('MSC alert identity missing');
    return [
      {
        areaName: area.area_name,
        file: id,
        identifier: id,
        reference: issued,
        headline: `${text(p.feature_name_en)}: ${type}`,
        type,
        level: text(p.risk_colour_en) || null,
        issuedAt: issued,
        expiresAt: expires,
        content: text(p.alert_text_en) || null,
        detailAvailable: true,
        sourceUrl: `${API}/${encodeURIComponent(id)}?f=json`,
        geometry: parseAlertGeometry(feature.geometry),
      },
    ];
  });
}

export async function fetchMscWarnings(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  if (area.latitude === null || area.longitude === null) throw new Error('MSC location requires coordinates');
  const radius = parseWeatherProviderConfig(area).nearbyRadiusKm ?? 35;
  const dy = radius / 110,
    dx = dy / Math.max(0.1, Math.cos((area.latitude * Math.PI) / 180));
  const url = new URL(API);
  url.search = new URLSearchParams({
    f: 'json',
    limit: '1000',
    bbox: [area.longitude - dx, area.latitude - dy, area.longitude + dx, area.latitude + dy].join(','),
  }).toString();
  const response = await (deps.fetchHttp ?? fetch)(url, {
    signal: AbortSignal.timeout(12_000),
    headers: { 'user-agent': 'NanoClawWeather/1.0' },
  });
  if (!response.ok) throw new Error(`MSC alerts HTTP ${response.status}`);
  const alerts = parseMscWarnings(await response.json(), area);
  if (!alerts.length) return [];
  const { places, focus } = await getWeatherNeighborhood(area);
  return alerts
    .filter((alert) => places.some((point) => alertGeometryContains(alert.geometry!, point)))
    .map((alert) => ({ ...alert, coverage: alertGeometryContains(alert.geometry!, focus) ? 'local' : 'nearby' }));
}
