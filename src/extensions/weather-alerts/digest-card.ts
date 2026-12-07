import { message } from '../../shared/i18n/messages.js';
import type { WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import { airBand, airLevel, localParts } from '../../shared/contracts/shared/weather-outlook.js';
import {
  airBadgeStyle,
  warningBadgeStyle,
  warningKind,
  warningSeverity,
  weatherKindFromQWeather,
  weatherSvg,
} from './assets/visuals.mjs';
import { weatherMapCopy } from './map-copy.js';
import type { WeatherMapPeriod } from './map-types.js';
import type { EditedLine } from './digest-editor.js';
import { airLevelText, pushText } from './push-copy.js';
import type { DayRain } from './rain-outlook.js';

export const DIGEST_PLACES_PER_IMAGE = 3;

export interface DigestWarning {
  label: string;
  provider: string;
  type: string | null;
  level: string | null;
}

export interface DigestPlace {
  name: string;
  timeZone: string;
  date: string;
  warnings: DigestWarning[];
  warningsUnknown: boolean;
  rain: DayRain | { kind: 'dry' } | null;
  lines: EditedLine[];
  aqi: number | null;
  periods: WeatherMapPeriod[];
}

const FACES = {
  good: 'M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01',
  moderate: 'M8 15h8M9 9h.01M15 9h.01',
  sensitive: 'M16 16s-1.5-2-4-2-4 2-4 2M9 9h.01M15 9h.01',
  unhealthy: 'M16 16s-1.5-2-4-2-4 2-4 2M7.5 8 10 9M14 9l2.5-1M9 10h.01M15 10h.01',
} as const;

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function airRow(aqi: number, locale: WeatherMapLocale): string {
  const band = airBand(aqi);
  const style = airBadgeStyle(band);
  const params = { level: airLevelText(airLevel(aqi), locale), aqi: String(Math.round(aqi)) };
  const text = pushText(
    message(band === 'sensitive' ? 'weatherPush.airTodayShort' : 'weatherPush.airToday', params),
    locale,
  );
  return `<div class="row"><span class="badge" style="background:${style.background};color:${style.color}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="${FACES[band]}"/></svg></span><span class="detail">${escapeHtml(text)}</span></div>`;
}

function warningRow(warning: DigestWarning): string {
  const severity = warningSeverity({ provider: warning.provider, level: warning.level, type: warning.type });
  const style = warningBadgeStyle(severity);
  const icon = weatherSvg(warningKind(warning.type ?? warning.label), true);
  return `<div class="row"><span class="badge warn" style="background:${style.background};color:${style.color};border:${style.border}">${icon}</span><span class="strong">${escapeHtml(warning.label)}</span></div>`;
}

function periodRow(period: WeatherMapPeriod, locale: WeatherMapLocale): string {
  const copy = weatherMapCopy(locale);
  const kind = weatherKindFromQWeather(period.conditionCode, period.key === 'day');
  const wordKind = kind === 'partly-cloudy-night' ? 'partly-cloudy-day' : kind;
  const word = (copy.conditions as Record<string, string>)[wordKind] ?? period.conditionText;
  return `<div class="period"><span class="icon">${weatherSvg(kind)}</span><span class="reading"><span class="label">${escapeHtml(copy[period.key])} ${escapeHtml(word)}</span><span class="temp">${Math.round(period.lowC)}~${Math.round(period.highC)}°</span></span></div>`;
}

function placeRow(place: DigestPlace, locale: WeatherMapLocale): string {
  const lines = [`<div class="name">${escapeHtml(place.name)}</div>`];
  for (const warning of place.warnings) lines.push(warningRow(warning));
  for (const line of place.lines) {
    if (line.kind === 'warning') continue;
    lines.push(`<div class="strong">${escapeHtml(line.sentence)}</div>`);
    if (line.detail) lines.push(`<div class="detail">${escapeHtml(line.detail)}</div>`);
  }
  if (place.aqi !== null) lines.push(airRow(place.aqi, locale));
  return `<section class="place"><div class="facts">${lines.join('')}</div><div class="periods">${place.periods.map((p) => periodRow(p, locale)).join('')}</div></section>`;
}

function clockHour(instant: string, timeZone: string): string {
  return String(localParts(Date.parse(instant), timeZone).hour).padStart(2, '0');
}

export function digestHours(place: Pick<DigestPlace, 'periods' | 'timeZone'>, locale: WeatherMapLocale): string[] {
  return place.periods.map((p) =>
    pushText(
      message(p.key === 'day' ? 'weatherPush.periodDay' : 'weatherPush.periodNight', {
        from: clockHour(p.startAt, place.timeZone),
        to: clockHour(p.endAt, place.timeZone),
      }),
      locale,
    ),
  );
}

export function groupDigestPlaces(places: readonly DigestPlace[], locale: WeatherMapLocale): DigestPlace[][] {
  const groups = new Map<string, DigestPlace[]>();
  for (const place of places) {
    const key = JSON.stringify([place.date, digestHours(place, locale)]);
    groups.set(key, [...(groups.get(key) ?? []), place]);
  }
  return [...groups.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / DIGEST_PLACES_PER_IMAGE) }, (_, i) =>
      group.slice(i * DIGEST_PLACES_PER_IMAGE, (i + 1) * DIGEST_PLACES_PER_IMAGE),
    ),
  );
}

export function weatherDigestHtml(places: readonly DigestPlace[], locale: WeatherMapLocale = 'zh-CN'): string {
  const date = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: '2-digit', day: '2-digit' }).format(
    new Date(`${places[0].date}T12:00:00Z`),
  );
  return `<!doctype html>
<html lang="${locale}" data-widget-ready="true"><head><meta charset="utf-8" /><style>
* { box-sizing: border-box; }
body { margin: 0; width: 900px; background: #fff; color: #18181b; font-family: 'PingFang SC', system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
header { padding: 31px 34px 25px; background: #f0f1f3; }
.date { font-size: 42px; line-height: 56px; font-weight: 600; }
.hours { display: flex; gap: 34px; font-size: 31px; line-height: 42px; color: #3f3f46; }
.place { display: flex; gap: 22px; padding: 28px 34px; border-bottom: 3px solid #e7e9ec; }
.place:last-of-type { border-bottom: 0; }
.facts { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.name { font-size: 42px; line-height: 56px; font-weight: 600; }
.strong { font-size: 36px; line-height: 50px; font-weight: 600; }
.detail { font-size: 31px; line-height: 42px; color: #3f3f46; }
.row { display: flex; align-items: center; gap: 11px; }
.badge { flex: none; width: 44px; height: 44px; border-radius: 17px; display: flex; align-items: center; justify-content: center; }
.badge svg { width: 33px; height: 33px; }
.badge.warn svg { width: 38px; height: 35px; }
.periods { flex: none; width: 257px; display: flex; flex-direction: column; gap: 17px; }
.period { display: flex; align-items: center; gap: 14px; }
.icon { flex: none; width: 73px; height: 67px; }
.icon svg { width: 100%; height: 100%; display: block; }
.reading { display: flex; flex-direction: column; }
.label { font-size: 28px; line-height: 36px; color: #3f3f46; }
.temp { font-size: 39px; line-height: 50px; font-weight: 600; }
</style></head><body>
<header><div class="date">${escapeHtml(date)}</div><div class="hours">${digestHours(places[0], locale)
    .map((h) => `<span>${escapeHtml(h)}</span>`)
    .join('')}</div></header>
${places.map((p) => placeRow(p, locale)).join('\n')}
</body></html>`;
}
