import { parse, type DefaultTreeAdapterMap } from 'parse5';

import type { DailyForecast, NormalizedWeatherAlert, OfficialAlertListItem } from './types.js';

type Element = DefaultTreeAdapterMap['element'];
type Node = DefaultTreeAdapterMap['node'];

const LIST_URL = 'https://product.weather.com.cn/alarm/grepalarm_cn.php';
const LIST_FALLBACK_URL = 'https://forecast.weather.com.cn/api/v1/traffic/alarm/alarmMap';
const DETAIL_BASE = 'https://product.weather.com.cn/alarm/webdata/';
const PUBLIC_DETAIL_BASE = 'https://www.weather.com.cn/alarm/newalarmcontent.shtml?file=';
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) NanoClawWeather/1.0';
const HTTP_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MIN_MS = 3_000;
const RETRY_DELAY_JITTER_MS = 2_000;

export interface WeatherSourceDeps {
  fetchHttp?: typeof fetch;
  signal?: AbortSignal;
  onSourceResult?: (
    source: 'china-weather-primary' | 'china-weather-fallback',
    operation: string,
    error: unknown | null,
  ) => void;
}

function parseJsonAssignment(raw: string): unknown {
  const trimmed = raw
    .trim()
    .replace(/^var\s+alarminfo\s*=\s*/, '')
    .replace(/;\s*$/, '');
  return JSON.parse(trimmed);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function textField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function coordinateField(value: unknown, min: number, max: number): number | null {
  const parsed = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
}

export function parseOfficialAlertList(raw: string): OfficialAlertListItem[] {
  const root = record(parseJsonAssignment(raw));
  const nested = record(root?.result);
  const data = Array.isArray(nested?.data) ? nested.data : Array.isArray(root?.data) ? root.data : null;
  if (!data) throw new Error('official alert list has no data array');
  const countValue = nested?.count ?? root?.count;
  const declaredCount = typeof countValue === 'string' || typeof countValue === 'number' ? Number(countValue) : NaN;
  if (!Number.isInteger(declaredCount) || declaredCount < 0 || declaredCount !== data.length) {
    throw new Error('official alert list count does not match the complete data array');
  }

  return data.flatMap((item) => {
    if (!Array.isArray(item)) throw new Error('official alert list contains a malformed item');
    const areaName = textField(item[0]);
    const file = textField(item[1]);
    const longitude = coordinateField(item[2], -180, 180);
    const latitude = coordinateField(item[3], -90, 90);
    const headline = textField(item[6]);
    if (!areaName || !file || !headline) throw new Error('official alert list item is incomplete');
    return [
      {
        areaName,
        file,
        identifier: textField(item[4]) || file,
        reference: textField(item[5]),
        headline,
        latitude,
        longitude,
      },
    ];
  });
}

class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`official weather source returned HTTP ${status}`);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchText(
  url: string,
  deps: WeatherSourceDeps,
  options: { retry: boolean } = { retry: false },
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
      const response = await (deps.fetchHttp ?? fetch)(url, {
        headers: { 'user-agent': USER_AGENT, referer: 'https://www.weather.com.cn/alarm/' },
        signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout,
      });
      if (!response.ok) throw new HttpStatusError(response.status);
      return await response.text();
    } catch (err) {
      const retryable = !(err instanceof HttpStatusError) || err.status >= 500;
      if (!options.retry || attempt > 0 || deps.signal?.aborted || !retryable) throw err;
      await sleep(RETRY_DELAY_MIN_MS + Math.random() * RETRY_DELAY_JITTER_MS, deps.signal);
    }
  }
}

export async function fetchOfficialAlertList(deps: WeatherSourceDeps = {}): Promise<OfficialAlertListItem[]> {
  const errors: string[] = [];
  const attempts = [
    { source: 'china-weather-primary', url: `${LIST_URL}?_=${Date.now()}` },
    { source: 'china-weather-fallback', url: LIST_FALLBACK_URL },
  ] as const;
  for (const { source, url } of attempts) {
    try {
      const result = parseOfficialAlertList(await fetchText(url, deps, { retry: true }));
      deps.onSourceResult?.(source, 'fetch official warning list', null);
      return result;
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      deps.onSourceResult?.(source, 'fetch official warning list', err);
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`all official warning-list sources failed: ${errors.join(' | ')}`);
}

export function parseOfficialAlertDetail(raw: string): Partial<NormalizedWeatherAlert> {
  const detail = record(parseJsonAssignment(raw));
  if (!detail) throw new Error('official alert detail is not an object');
  return {
    headline: textField(detail.head),
    identifier: textField(detail.identifier),
    reference: textField(detail.references),
    type: textField(detail.SIGNALTYPE) || null,
    level: textField(detail.SIGNALLEVEL) || null,
    issuedAt: textField(detail.ISSUETIME) || null,
    expiresAt: textField(detail.RELIEVETIME) || null,
    content: textField(detail.ISSUECONTENT) || null,
  };
}

export async function enrichOfficialAlert(
  item: OfficialAlertListItem,
  deps: WeatherSourceDeps = {},
): Promise<NormalizedWeatherAlert> {
  let detail: Partial<NormalizedWeatherAlert> = {};
  let detailAvailable = false;
  try {
    detail = parseOfficialAlertDetail(await fetchText(`${DETAIL_BASE}${encodeURIComponent(item.file)}`, deps));
    detailAvailable = true;
  } catch (err) {
    if (deps.signal?.aborted) throw err;
  }
  return {
    ...item,
    headline: detail.headline || item.headline,
    identifier: detail.identifier || item.identifier,
    reference: detail.reference || item.reference,
    type: detail.type ?? item.headline.match(/发布(.+?)(?:白色|蓝色|黄色|橙色|红色)预警/)?.[1] ?? null,
    level: detail.level ?? item.headline.match(/(白色|蓝色|黄色|橙色|红色)预警/)?.[1] ?? null,
    issuedAt: detail.issuedAt ?? null,
    expiresAt: detail.expiresAt ?? null,
    content: detail.content ?? null,
    detailAvailable,
    sourceUrl: `${PUBLIC_DETAIL_BASE}${encodeURIComponent(item.file)}`,
  };
}

function isElement(node: Node): node is Element {
  return typeof node === 'object' && node !== null && 'tagName' in node;
}

function attr(element: Element, name: string): string | null {
  return element.attrs.find((item) => item.name === name)?.value ?? null;
}

function hasClass(element: Element, className: string): boolean {
  return (attr(element, 'class') ?? '').split(/\s+/).includes(className);
}

function children(node: Node): Node[] {
  return 'childNodes' in node && Array.isArray(node.childNodes) ? (node.childNodes as Node[]) : [];
}

function descendants(node: Node): Node[] {
  const out: Node[] = [];
  for (const child of children(node)) {
    out.push(child, ...descendants(child));
  }
  return out;
}

function nodeText(node: Node): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  return children(node).map(nodeText).join(' ').replace(/\s+/g, ' ').trim();
}

function firstElement(root: Node, predicate: (element: Element) => boolean): Element | null {
  for (const node of [root, ...descendants(root)]) {
    if (isElement(node) && predicate(node)) return node;
  }
  return null;
}

function forecastPeriod(li: Element): { label: string; weather: string; temperature: string; wind: string } | null {
  const label = nodeText(firstElement(li, (el) => el.tagName === 'h1') ?? li);
  if (!label.includes('白天') && !label.includes('夜间')) return null;
  const weatherEl = firstElement(li, (el) => el.tagName === 'p' && hasClass(el, 'wea'));
  const tempEl = firstElement(li, (el) => el.tagName === 'p' && hasClass(el, 'tem'));
  const windEl = firstElement(li, (el) => el.tagName === 'p' && hasClass(el, 'win'));
  const windLabel = windEl ? firstElement(windEl, (el) => el.tagName === 'span' && attr(el, 'title') !== null) : null;
  const windDirection = windLabel ? attr(windLabel, 'title') : null;
  const windStrength = windEl ? nodeText(windEl) : '';
  return {
    label,
    weather: weatherEl ? attr(weatherEl, 'title') || nodeText(weatherEl) : '',
    temperature: tempEl ? nodeText(tempEl).replace(/°C|℃/g, '').trim() : '',
    wind: [windDirection, windStrength].filter(Boolean).join(' '),
  };
}

export function parseDailyForecast(
  raw: string,
  input: { areaName: string; sourceLocationId: string; sourceUrl: string },
): DailyForecast {
  const document = parse(raw) as unknown as Node;
  const today = firstElement(document, (el) => attr(el, 'id') === 'today');
  if (!today) throw new Error('official forecast page has no today block');
  const crumbs = firstElement(document, (el) => hasClass(el, 'crumbs'));
  const officialLocation = crumbs
    ? descendants(crumbs)
        .filter((node): node is Element => isElement(node) && node.tagName === 'span')
        .map(nodeText)
        .filter(Boolean)
        .at(-1)
    : null;
  if (officialLocation && !input.areaName.includes(officialLocation)) {
    throw new Error(`station code resolves to ${officialLocation}, not ${input.areaName}`);
  }
  const periods = descendants(today)
    .filter((node): node is Element => isElement(node) && node.tagName === 'li')
    .map(forecastPeriod)
    .filter((period): period is NonNullable<typeof period> => period !== null);
  const day = periods.find((period) => period.label.includes('白天'));
  const night = periods.find((period) => period.label.includes('夜间'));
  if (!day || !night || !day.weather || !night.weather || !day.temperature || !night.temperature) {
    throw new Error('official forecast page is missing day/night fields');
  }
  const updateInput = firstElement(document, (el) => attr(el, 'id') === 'fc_24h_internal_update_time');
  const publishedAt = updateInput ? attr(updateInput, 'value') : null;
  return {
    areaName: input.areaName,
    sourceProvider: 'china-weather',
    sourceLocationId: input.sourceLocationId,
    forecastLocalDate: publishedAt?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null,
    timeZone: 'Asia/Shanghai',
    dayWeather: day.weather,
    nightWeather: night.weather,
    highC: day.temperature,
    lowC: night.temperature,
    dayWind: day.wind,
    nightWind: night.wind,
    publishedAt,
    sourceUrl: input.sourceUrl,
  };
}

export async function fetchDailyForecast(
  areaName: string,
  stationCode: string,
  deps: WeatherSourceDeps = {},
): Promise<DailyForecast> {
  const sourceUrl = `https://www.weather.com.cn/weather1d/${encodeURIComponent(stationCode)}.shtml`;
  return parseDailyForecast(await fetchText(sourceUrl, deps), {
    areaName,
    sourceLocationId: stationCode,
    sourceUrl,
  });
}
