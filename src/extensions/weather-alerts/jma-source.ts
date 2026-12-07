import { parseWeatherProviderConfig, matchesConfiguredTerms } from './provider-config.js';
import type { DailyForecast, NormalizedWeatherAlert, WeatherAlertAreaRow } from './types.js';
import type { WeatherSourceDeps } from './sources.js';

const JMA_BASE = 'https://www.jma.go.jp/bosai';
const AREA_URL = `${JMA_BASE}/common/const/area.json`;
const HTTP_TIMEOUT_MS = 5_000;

interface ActiveJmaKind {
  areaCode: string;
  code: string;
  status: string;
  additions: string[];
  reportDatetime: string;
  headlineText: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record).filter((item): item is Record<string, unknown> => item !== null) : [];
}

async function fetchJson(url: string, deps: WeatherSourceDeps): Promise<unknown> {
  const response = await (deps.fetchHttp ?? fetch)(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`JMA returned HTTP ${response.status}`);
  return response.json();
}

function areaNames(raw: unknown): Map<string, string> {
  const root = record(raw);
  if (!root) throw new Error('JMA area definition is not an object');
  const out = new Map<string, string>();
  for (const key of ['centers', 'offices', 'class10s', 'class15s', 'class20s']) {
    const group = record(root[key]);
    if (!group) continue;
    for (const [code, value] of Object.entries(group)) {
      const item = record(value);
      const localName = text(item?.name);
      const englishName = text(item?.enName);
      const name = [localName, englishName && englishName !== localName ? englishName : ''].filter(Boolean).join(' / ');
      if (name) out.set(code, name);
    }
  }
  if (out.size === 0) throw new Error('JMA area definition has no named areas');
  return out;
}

export const WARNING_NAMES: Record<string, { name: string; level: string }> = {
  '02': { name: '暴風雪警報', level: '警報' },
  '03': { name: '大雨警報', level: 'レベル3' },
  '05': { name: '暴風警報', level: '警報' },
  '06': { name: '大雪警報', level: '警報' },
  '07': { name: '波浪警報', level: '警報' },
  '08': { name: '高潮警報', level: 'レベル3' },
  '09': { name: '土砂災害警報', level: 'レベル3' },
  '10': { name: '大雨注意報', level: 'レベル2' },
  '12': { name: '大雪注意報', level: '注意報' },
  '13': { name: '風雪注意報', level: '注意報' },
  '14': { name: '雷注意報', level: '注意報' },
  '15': { name: '強風注意報', level: '注意報' },
  '16': { name: '波浪注意報', level: '注意報' },
  '17': { name: '融雪注意報', level: '注意報' },
  '19': { name: '高潮注意報', level: 'レベル2' },
  '20': { name: '濃霧注意報', level: '注意報' },
  '21': { name: '乾燥注意報', level: '注意報' },
  '22': { name: 'なだれ注意報', level: '注意報' },
  '23': { name: '低温注意報', level: '注意報' },
  '24': { name: '霜注意報', level: '注意報' },
  '25': { name: '着氷注意報', level: '注意報' },
  '26': { name: '着雪注意報', level: '注意報' },
  '29': { name: '土砂災害注意報', level: 'レベル2' },
  '32': { name: '暴風雪特別警報', level: '特別警報' },
  '33': { name: '大雨特別警報', level: 'レベル5' },
  '35': { name: '暴風特別警報', level: '特別警報' },
  '36': { name: '大雪特別警報', level: '特別警報' },
  '37': { name: '波浪特別警報', level: '特別警報' },
  '38': { name: '高潮特別警報', level: 'レベル5' },
  '39': { name: '土砂災害特別警報', level: 'レベル5' },
  '43': { name: '大雨危険警報', level: 'レベル4' },
  '48': { name: '高潮危険警報', level: 'レベル4' },
  '49': { name: '土砂災害危険警報', level: 'レベル4' },
};

function latestActiveKinds(raw: unknown, groupNames: readonly string[]): ActiveJmaKind[] {
  if (!Array.isArray(raw)) throw new Error('JMA R8 warning response is not an array');
  const active = new Map<string, ActiveJmaKind>();
  if (records(raw).length !== raw.length) throw new Error('JMA warning report is malformed');
  const reports = records(raw).sort((a, b) => text(a.reportDatetime).localeCompare(text(b.reportDatetime)));
  for (const report of reports) {
    const warning = record(report.warning);
    const reportDatetime = text(report.reportDatetime);
    const family = text(report.dataTypeCode) || 'legacy';
    if (!warning || !reportDatetime || !Number.isFinite(Date.parse(reportDatetime)))
      throw new Error('JMA warning report is incomplete');
    if (!groupNames.some((name) => Array.isArray(warning[name])))
      throw new Error('JMA warning report has no area groups');
    for (const groupName of groupNames) {
      if (warning[groupName] === undefined) continue;
      if (
        !Array.isArray(warning[groupName]) ||
        records(warning[groupName]).length !== (warning[groupName] as unknown[]).length
      )
        throw new Error('JMA warning area group is malformed');
      for (const item of records(warning[groupName])) {
        const areaCode = text(item.areaCode);
        if (!areaCode || !Array.isArray(item.kinds) || records(item.kinds).length !== item.kinds.length)
          throw new Error('JMA warning kinds are malformed');
        for (const kind of records(item.kinds)) {
          const code = text(kind.code);
          const status = text(kind.status);
          if (!status) throw new Error('JMA warning status is missing');
          const prefix = `${family}\0${areaCode}\0`;
          if (!code && status === '発表警報・注意報はなし') {
            for (const existing of active.keys()) if (existing.startsWith(prefix)) active.delete(existing);
            continue;
          }
          if (!code) throw new Error('JMA warning kind has no area or code');
          const key = `${prefix}${code}`;
          if (status === '解除' || status === '発表警報・注意報はなし') {
            active.delete(key);
            continue;
          }
          active.set(key, {
            areaCode,
            code,
            status,
            additions: Array.isArray(kind.additions)
              ? kind.additions.filter((value): value is string => typeof value === 'string')
              : [],
            reportDatetime,
            headlineText: text(report.headlineText),
          });
        }
      }
    }
  }
  return [...active.values()];
}

export function parseJmaWarnings(
  raw: unknown,
  areaDefinition: unknown,
  area: WeatherAlertAreaRow,
): NormalizedWeatherAlert[] {
  const names = areaNames(areaDefinition);
  const terms = parseWeatherProviderConfig(area).matchTerms ?? [];
  const groupNames = terms.length > 0 ? ['class10Items', 'class15Items', 'class20Items'] : ['class10Items'];
  return latestActiveKinds(raw, groupNames).flatMap((kind) => {
    const officialArea = names.get(kind.areaCode) ?? kind.areaCode;
    if (terms.length > 0 && !matchesConfiguredTerms(officialArea, terms)) return [];
    const warning = WARNING_NAMES[kind.code] ?? { name: `気象警報コード ${kind.code}`, level: kind.status };
    const identifier = `jma:${area.source_location_id}:${kind.areaCode}:${kind.code}`;
    return [
      {
        areaName: area.area_name,
        file: identifier,
        identifier,
        reference: kind.reportDatetime,
        headline: `${officialArea}：${warning.name}`,
        type: warning.name,
        level: warning.level,
        issuedAt: kind.reportDatetime,
        expiresAt: null,
        content: [kind.headlineText, kind.additions.join('、')].filter(Boolean).join('\n') || null,
        detailAvailable: true,
        sourceUrl: `${JMA_BASE}/warning/#area_type=offices&area_code=${encodeURIComponent(area.source_location_id)}`,
      },
    ];
  });
}

export async function fetchJmaWarnings(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert[]> {
  const warningUrl = `${JMA_BASE}/warning/data/r8/${encodeURIComponent(area.source_location_id)}.json`;
  const [warnings, areas] = await Promise.all([fetchJson(warningUrl, deps), fetchJson(AREA_URL, deps)]);
  return parseJmaWarnings(warnings, areas, area);
}

function datePart(value: unknown): string {
  return text(value).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? '';
}

function numericStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((item) => text(item)).filter((item) => item !== '' && Number.isFinite(Number(item)))
    : [];
}

export function parseJmaDailyForecast(raw: unknown, area: WeatherAlertAreaRow, sourceUrl: string): DailyForecast {
  if (!Array.isArray(raw)) throw new Error('JMA forecast response is not an array');
  const root = record(raw[0]);
  const timeSeries = records(root?.timeSeries);
  const config = parseWeatherProviderConfig(area);
  const weatherSeries = timeSeries.find((series) =>
    records(series.areas).some((entry) => Array.isArray(entry.weathers)),
  );
  const weatherAreas = records(weatherSeries?.areas);
  const weatherArea =
    weatherAreas.find((entry) => text(record(entry.area)?.code) === config.forecastAreaCode) ?? weatherAreas[0];
  const weatherDates = Array.isArray(weatherSeries?.timeDefines) ? weatherSeries.timeDefines.map(datePart) : [];
  const weatherValues = Array.isArray(weatherArea?.weathers) ? weatherArea.weathers.map(text) : [];
  const winds = Array.isArray(weatherArea?.winds) ? weatherArea.winds.map(text) : [];
  const forecastIndex = weatherDates.length > 1 ? 1 : 0;
  const forecastDate = weatherDates[forecastIndex];
  const weather = weatherValues[forecastIndex];
  if (!root || !forecastDate || !weather) throw new Error('JMA forecast has no usable weather period');

  let lows: string[] = [];
  let highs: string[] = [];
  const weekly = record(raw[1]);
  for (const series of records(weekly?.timeSeries)) {
    const dates = Array.isArray(series.timeDefines) ? series.timeDefines.map(datePart) : [];
    const index = dates.indexOf(forecastDate);
    if (index < 0) continue;
    for (const entry of records(series.areas)) {
      const min = Array.isArray(entry.tempsMin) ? text(entry.tempsMin[index]) : '';
      const max = Array.isArray(entry.tempsMax) ? text(entry.tempsMax[index]) : '';
      if (min && max) {
        lows = [min];
        highs = [max];
        break;
      }
    }
    if (lows.length > 0) break;
  }
  if (lows.length === 0) {
    for (const series of timeSeries) {
      const dates = Array.isArray(series.timeDefines) ? series.timeDefines.map(datePart) : [];
      for (const entry of records(series.areas)) {
        const values = numericStrings(entry.temps).filter((_value, index) => dates[index] === forecastDate);
        lows.push(...values);
        highs.push(...values);
      }
    }
  }
  const numbers = [...lows, ...highs].map(Number).filter(Number.isFinite);
  if (numbers.length === 0) throw new Error('JMA forecast has no usable temperature values');
  return {
    areaName: area.area_name,
    sourceProvider: 'jma',
    sourceLocationId: area.source_location_id,
    forecastLocalDate: forecastDate,
    timeZone: 'Asia/Tokyo',
    dayWeather: weather,
    nightWeather: weather,
    highC: String(Math.max(...numbers)),
    lowC: String(Math.min(...numbers)),
    dayWind: winds[forecastIndex] ?? '',
    nightWind: winds[forecastIndex] ?? '',
    publishedAt: text(root.reportDatetime) || null,
    sourceUrl,
  };
}

export async function fetchJmaDailyForecast(
  area: WeatherAlertAreaRow,
  deps: WeatherSourceDeps = {},
): Promise<DailyForecast> {
  const sourceUrl = `${JMA_BASE}/forecast/data/forecast/${encodeURIComponent(area.source_location_id)}.json`;
  return parseJmaDailyForecast(await fetchJson(sourceUrl, deps), area, sourceUrl);
}
