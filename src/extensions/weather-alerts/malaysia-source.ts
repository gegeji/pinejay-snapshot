import { createHash } from 'node:crypto';

import { matchesConfiguredTerms, parseWeatherProviderConfig } from './provider-config.js';
import type { DailyForecast, NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const WARNING_URL = 'https://api.data.gov.my/weather/warning/?limit=1000';
const FORECAST_URL = 'https://api.data.gov.my/weather/forecast/';
const HTTP_TIMEOUT_MS = 5_000;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function malaysiaTime(value: string): number {
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}+08:00`);
}

async function fetchJson(url: string, deps: WeatherSourceDeps): Promise<unknown> {
  const response = await (deps.fetchHttp ?? fetch)(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Malaysia weather API returned HTTP ${response.status}`);
  return response.json();
}

export function parseMalaysiaWarnings(
  raw: unknown,
  area: WeatherAlertAreaRow,
  now = new Date(),
): NormalizedWeatherAlert[] {
  if (!Array.isArray(raw)) throw new Error('Malaysia warning response is not an array');
  const terms = parseWeatherProviderConfig(area).matchTerms ?? [];
  if (terms.length === 0) throw new Error('Malaysia warning location has no official-name match terms');
  const matches = raw.flatMap((value) => {
    const row = record(value);
    const issue = record(row?.warning_issue);
    const issuedAt = text(issue?.issued);
    const validFrom = text(row?.valid_from);
    const validTo = text(row?.valid_to);
    const title = text(issue?.title_en) || text(issue?.title_bm);
    const heading = text(row?.heading_en) || text(row?.heading_bm) || title;
    const body = text(row?.text_en) || text(row?.text_bm);
    const instruction = text(row?.instruction_en) || text(row?.instruction_bm);
    if (/rough seas|shipping|malaysian waters|laut bergelora|perkapalan/i.test(`${title}\n${heading}`)) return [];
    const expiry = malaysiaTime(validTo);
    if (!row || !issuedAt || !validTo || !heading || !Number.isFinite(expiry) || expiry <= now.getTime()) return [];
    if (!matchesConfiguredTerms([heading, body, instruction].join('\n'), terms)) return [];
    const identifier = `met-malaysia-${createHash('sha256')
      .update(JSON.stringify({ issuedAt, heading, body }))
      .digest('hex')
      .slice(0, 24)}`;
    return [
      {
        areaName: area.area_name,
        file: identifier,
        identifier,
        reference: validFrom || issuedAt,
        headline: heading,
        type: title || heading,
        level: null,
        issuedAt,
        expiresAt: validTo,
        content: [body, instruction].filter(Boolean).join('\n\n') || null,
        detailAvailable: true,
        sourceUrl: 'https://www.met.gov.my/en/',
      },
    ];
  });
  const latest = new Map<string, NormalizedWeatherAlert>();
  for (const alert of matches) {
    const prior = latest.get(alert.identifier);
    if (!prior || malaysiaTime(alert.reference) >= malaysiaTime(prior.reference)) latest.set(alert.identifier, alert);
  }
  return [...latest.values()];
}

export async function fetchMalaysiaWarnings(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  return parseMalaysiaWarnings(await fetchJson(WARNING_URL, deps), area);
}

export function parseMalaysiaDailyForecast(raw: unknown, area: WeatherAlertAreaRow, sourceUrl: string): DailyForecast {
  if (!Array.isArray(raw)) throw new Error('Malaysia forecast response is not an array');
  const rows = raw
    .map(record)
    .filter((row): row is Record<string, unknown> => row !== null)
    .sort((a, b) => text(a.date).localeCompare(text(b.date)));
  const row = rows[0];
  const date = text(row?.date);
  const high = row?.max_temp;
  const low = row?.min_temp;
  if (!row || !date || typeof high !== 'number' || typeof low !== 'number') {
    throw new Error('Malaysia forecast is missing date or temperature fields');
  }
  return {
    areaName: area.area_name,
    sourceProvider: 'met-malaysia',
    sourceLocationId: area.source_location_id,
    forecastLocalDate: date,
    timeZone: 'Asia/Kuala_Lumpur',
    dayWeather: [text(row.morning_forecast), text(row.afternoon_forecast)].filter(Boolean).join(' / '),
    nightWeather: text(row.night_forecast) || text(row.summary_forecast),
    highC: String(high),
    lowC: String(low),
    dayWind: '',
    nightWind: '',
    publishedAt: null,
    sourceUrl,
  };
}

export async function fetchMalaysiaDailyForecast(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<DailyForecast> {
  const url = new URL(FORECAST_URL);
  url.searchParams.set('contains', `${area.source_location_id}@location__location_id`);
  url.searchParams.set('limit', '14');
  return parseMalaysiaDailyForecast(await fetchJson(url.toString(), deps), area, url.toString());
}
