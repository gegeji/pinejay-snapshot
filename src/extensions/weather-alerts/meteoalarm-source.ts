import { XMLParser } from 'fast-xml-parser';

import { matchesConfiguredTerms, parseWeatherProviderConfig } from './provider-config.js';
import type { NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const HTTP_TIMEOUT_MS = 5_000;
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true });

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function array(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function linkBy(entry: Record<string, unknown>, predicate: (link: Record<string, unknown>) => boolean): string {
  for (const value of array(entry.link)) {
    const link = record(value);
    if (link && predicate(link)) return text(link['@_href']);
  }
  return '';
}

export function parseMeteoAlarmWarnings(
  raw: string,
  area: WeatherAlertAreaRow,
  now = new Date(),
): NormalizedWeatherAlert[] {
  const root = record(parser.parse(raw));
  const feed = record(root?.feed);
  if (!feed) throw new Error('MeteoAlarm Atom response has no feed');
  const config = parseWeatherProviderConfig(area);
  return array(feed.entry).flatMap((value) => {
    const entry = record(value);
    if (!entry) return [];
    const geocode = record(entry.geocode);
    const geocodeValue = text(geocode?.value);
    const areaDescription = text(entry.areaDesc);
    const title = text(entry.title);
    const event = text(entry.event);
    const expiresAt = text(entry.expires);
    const expiry = Date.parse(expiresAt);
    if (!title || !event || !expiresAt || !Number.isFinite(expiry) || expiry <= now.getTime()) return [];
    if (text(entry.status) && text(entry.status) !== 'Actual') return [];
    if (text(entry.message_type) === 'Cancel') return [];
    if (config.geocode && geocodeValue !== config.geocode) return [];
    if (config.matchTerms && !matchesConfiguredTerms(`${areaDescription}\n${title}`, config.matchTerms)) return [];
    const baseIdentifier = text(entry.identifier) || text(entry.id);
    if (!baseIdentifier) return [];
    const identifier = `${baseIdentifier}:${geocodeValue || areaDescription}`;
    const sourceUrl =
      linkBy(entry, (link) => text(link['@_type']) === 'application/cap+xml') ||
      linkBy(entry, (link) => text(link['@_href']).startsWith('https://meteoalarm.org')) ||
      'https://meteoalarm.org/';
    return [
      {
        areaName: area.area_name,
        file: identifier,
        identifier,
        reference: geocodeValue || areaDescription,
        headline: title,
        type: event,
        level: text(entry.severity) || null,
        issuedAt: text(entry.sent) || text(entry.published) || null,
        expiresAt,
        content: areaDescription ? `Official warning area: ${areaDescription}` : null,
        detailAvailable: false,
        sourceUrl,
      },
    ];
  });
}

function feedUrl(countrySlug: string): string {
  if (!/^[a-z][a-z-]{1,50}$/.test(countrySlug)) throw new Error('MeteoAlarm country slug is invalid');
  return `https://feeds.meteoalarm.org/feeds/meteoalarm-legacy-atom-${countrySlug}`;
}

export async function fetchMeteoAlarmWarnings(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  const url = feedUrl(area.source_location_id);
  const response = await (deps.fetchHttp ?? fetch)(url, {
    headers: { 'user-agent': 'NanoClawWeather/1.0 (personal Host weather monitor)' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`MeteoAlarm feed returned HTTP ${response.status}`);
  return parseMeteoAlarmWarnings(await response.text(), area);
}
