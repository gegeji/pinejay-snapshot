import type { WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import { queueAdminNotice } from '../ops-alerts/index.js';
import { createHash } from 'node:crypto';
import { log } from '../../shared/log.js';
import { weatherHost } from './host.js';
import { renderWeatherDigestImage, renderWeatherMap } from './map-renderer.js';
import { recordDigestReadResult, recordWeatherJobResult, type WeatherJobKey } from './health.js';
import { readDigestDays, readFreshWeatherAlertAreaState, recordDigestDay, recordRainNotice } from './store.js';
import { digestCandidates, type DigestCandidateInput } from './digest-candidates.js';
import { editDigest } from './digest-editor.js';
import { DIGEST_PARTS, readDigestData, shiftDate, type DigestData, type DigestPart } from './digest-data.js';
import { registeredAreaWarningCoverage, shortWeatherPlaceName } from './map-coverage.js';
import { warningKind, warningSeverity } from './assets/visuals.mjs';
import { message } from '../../shared/i18n/messages.js';
import { airLevel } from '../../shared/contracts/shared/weather-outlook.js';
import { groupDigestPlaces, weatherDigestHtml, type DigestPlace } from './digest-card.js';
import { weatherForecastDate } from './map-forecast.js';
import { fetchAir } from './map-outlook.js';
import { airLevelText, chanceClause, mmText, pushText } from './push-copy.js';
import { areaTimeZone, focusPlace } from './push-places.js';
import { dayRain, fetchPlaceRain, type DayRain } from './rain-outlook.js';
import type {
  NormalizedWeatherAlert,
  WeatherAlertMonitor,
  WeatherAlertSubscriptionRow,
  WeatherAlertTransition,
} from './types.js';
import { transitionTaskId } from './transitions.js';
import { mirrorWeatherToWechat } from './wechat-copy.js';

function deliverySession(monitor: WeatherAlertMonitor): string {
  if (!monitor.session_id) throw new Error('Weather monitor has no delivery session');
  return monitor.session_id;
}

export function weatherMessageQueued(monitor: WeatherAlertMonitor, id: string): boolean {
  return weatherHost().messages.queued(monitor.agent_group_id, deliverySession(monitor), id);
}

function warningName(alert: NormalizedWeatherAlert): string {
  return alert.type && alert.level ? alert.type + alert.level + '预警' : alert.headline;
}

export type WeatherTextFormat = 'markdown' | 'plain';

const FACT_BREAK: Record<WeatherTextFormat, string> = { markdown: '  \n', plain: '\n' };

function linkedWarningName(alert: NormalizedWeatherAlert, format: WeatherTextFormat = 'markdown', suffix = ''): string {
  if (format === 'plain') return [warningName(alert) + suffix, alert.sourceUrl].filter(Boolean).join(' ');
  const label = warningName(alert).replace(/[\\[\]]/g, '\\$&');
  const link = alert.sourceUrl.replace(/[\s()\\<>]/g, (character) =>
    character === '(' ? '%28' : character === ')' ? '%29' : encodeURIComponent(character),
  );
  return `[${label}](${link})${suffix}`;
}

export function renderWeatherChanges(
  transitions: readonly WeatherAlertTransition[],
  providers: ReadonlyMap<string, string> = new Map(),
  notes: ReadonlyMap<WeatherAlertTransition, string> = new Map(),
  format: WeatherTextFormat = 'markdown',
): string {
  const grouped = new Map<string, WeatherAlertTransition[]>();
  for (const t of transitions) {
    const a = t.current ?? t.previous!;
    const key = JSON.stringify([
      providers.get(t.areaName),
      a.identifier || a.file,
      a.areaName,
      t.kind,
      t.previous?.level,
      t.current?.level,
    ]);
    grouped.set(key, [...(grouped.get(key) ?? []), t]);
  }
  const isNearby = (group: WeatherAlertTransition[]) =>
    group.every((item) => (item.current?.coverage ?? item.previous?.coverage) === 'nearby');
  const noted = new Set<string>();
  const lines = [...grouped.values()]
    .sort((a, b) => Number(isNearby(a)) - Number(isNearby(b)))
    .map((group) => {
      const t = group[0];
      const a = t.current ?? t.previous!;
      const nearby = isNearby(group);
      const name = nearby
        ? shortWeatherPlaceName(a.areaName)
        : [
            ...new Set(
              group
                .filter((item) => (item.current?.coverage ?? item.previous?.coverage) !== 'nearby')
                .map((item) => {
                  const scope = registeredAreaWarningCoverage(item.current ?? item.previous!, item.areaName);
                  return shortWeatherPlaceName(item.areaName) + (scope === 'partial' ? '（部分地区）' : '');
                }),
            ),
          ].join('、');
      const context = nearby
        ? `${[...new Set(group.map((item) => shortWeatherPlaceName(item.areaName)))].join('、')}周边，`
        : '';
      if (t.kind === 'cleared') return `${context}${name}：${linkedWarningName(a, format, '已解除')}`;
      const linked = linkedWarningName(a, format);
      let action = '新增';
      if (t.previous) {
        const provider = providers.get(t.areaName) ?? 'china-weather';
        const before = warningSeverity({ provider, ...t.previous }).rank;
        const after = warningSeverity({ provider, ...a }).rank;
        action =
          before !== null && after !== null && before !== after ? (after > before ? '升级为' : '降级为') : '更新';
      }
      const forecast = group.flatMap((item) => {
        const note = notes.get(item);
        if (!note || noted.has(note)) return [];
        noted.add(note);
        return [note];
      });
      return [`${context}${name}：${action}${linked}`, ...forecast].join(FACT_BREAK[format]);
    });
  const [first, ...rest] = [...new Set(lines)];
  if (format === 'plain') return [first, ...rest].join(FACT_BREAK.plain);
  const colon = first.indexOf('：');
  return [colon > 0 ? `**${first.slice(0, colon)}**${first.slice(colon)}` : first, ...rest].join(FACT_BREAK.markdown);
}

export function queueWeatherMessage(
  monitor: WeatherAlertMonitor,
  id: string,
  text: string,
  files: Array<{ filename: string; bytes: Buffer }> = [],
): void {
  if (weatherMessageQueued(monitor, id)) return;
  const host = weatherHost();
  const sessionId = deliverySession(monitor);
  const target = host.sessions.query.replyRoute(monitor.agent_group_id, sessionId);
  if (target?.status !== 'active') throw new Error('Weather delivery session is not active');
  if (!target.route) throw new Error('Weather delivery session has no channel');
  host.messages.send(monitor.agent_group_id, sessionId, {
    id,
    kind: 'chat',
    platformId: target.route.platformId,
    channelType: target.route.channelType,
    threadId: target.route.threadId,
    content: JSON.stringify({ text, ...(files.length ? { files: files.map((f) => f.filename) } : {}) }),
    files: files.map((file) => ({ filename: file.filename, data: file.bytes })),
  });
}

function mapJob(monitor: WeatherAlertMonitor, area: WeatherAlertSubscriptionRow): WeatherJobKey {
  return { job: 'render-current-map', agentGroupId: monitor.agent_group_id, subscriptionId: area.subscription_id };
}

const RAIN_FORECAST_WARNINGS = new Set(['heavy-rain', 'rain', 'thunderstorm', 'thunder-hail', 'typhoon']);
const AIR_FORECAST_WARNINGS = new Set(['haze', 'dust']);
const AIR_NOW_MAX_AGE_MS = 3 * 60 * 60_000;

function raisesLocalWarning(t: WeatherAlertTransition, provider: string): boolean {
  if (!t.current || (t.current.coverage ?? 'local') !== 'local') return false;
  if (!t.previous) return true;
  const before = warningSeverity({ provider, ...t.previous }).rank;
  const after = warningSeverity({ provider, ...t.current }).rank;
  return before !== null && after !== null && after > before;
}

async function rainForecastLine(
  area: WeatherAlertSubscriptionRow,
  now: number,
  locale: WeatherMapLocale,
): Promise<string | null> {
  const forecast = await fetchPlaceRain(await focusPlace(area), { now });
  const timeZone = areaTimeZone(area);
  const describe = (rain: DayRain, key: 'weatherPush.alertRainToday' | 'weatherPush.alertRainTomorrow') =>
    pushText(
      message(key, {
        from: String(rain.from),
        to: String(rain.to),
        mm: mmText(rain.totalMm),
        chance: chanceClause(rain.maxProbability, locale),
      }),
      locale,
    );
  const today = dayRain(forecast, 'today', now, timeZone);
  if (today && !('kind' in today)) return describe(today, 'weatherPush.alertRainToday');
  const tomorrow = dayRain(forecast, 'tomorrow', now, timeZone);
  return tomorrow && !('kind' in tomorrow) ? describe(tomorrow, 'weatherPush.alertRainTomorrow') : null;
}

async function airForecastLine(
  area: WeatherAlertSubscriptionRow,
  now: number,
  locale: WeatherMapLocale,
): Promise<string | null> {
  const air = await fetchAir(await focusPlace(area), areaTimeZone(area), { now });
  const aqi = air.current.usAqi;
  if (aqi === null || now - Date.parse(air.current.time) > AIR_NOW_MAX_AGE_MS) return null;
  const level = airLevel(aqi);
  if (level === 'good') return null;
  return pushText(
    message('weatherPush.alertAir', { level: airLevelText(level, locale), aqi: String(Math.round(aqi)) }),
    locale,
  );
}

async function warningForecastNotes(
  monitor: WeatherAlertMonitor,
  transitions: readonly WeatherAlertTransition[],
  locale: WeatherMapLocale,
): Promise<Map<WeatherAlertTransition, string>> {
  const now = Date.now();
  const notes = new Map<WeatherAlertTransition, string>();
  const read = new Map<string, Promise<string | null>>();
  const eligible = transitions.flatMap((t) => {
    const area = monitor.areas.find((a) => a.area_name === t.areaName);
    if (!area || !raisesLocalWarning(t, area.provider)) return [];
    const kind = warningKind(t.current!.type || t.current!.headline);
    const line = RAIN_FORECAST_WARNINGS.has(kind) ? 'rain' : AIR_FORECAST_WARNINGS.has(kind) ? 'air' : null;
    return line ? [{ t, area, line }] : [];
  });
  const places = new Set(eligible.map((e) => e.area.area_name));
  for (const { t, area, line } of eligible) {
    const key = `${area.area_name}\0${line}`;
    if (!read.has(key))
      read.set(
        key,
        (line === 'rain' ? rainForecastLine(area, now, locale) : airForecastLine(area, now, locale)).catch((error) => {
          log.warn('Weather warning forecast line unavailable', {
            areaName: area.area_name,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }),
      );
    const text = await read.get(key)!;
    if (!text) continue;
    notes.set(
      t,
      places.size > 1
        ? pushText(
            message('weatherPush.placeLine', { place: shortWeatherPlaceName(area.area_name), line: text }),
            locale,
          )
        : text,
    );
  }
  return notes;
}

export async function enqueueWeatherAlertSummary(
  monitor: WeatherAlertMonitor,
  transitions: readonly WeatherAlertTransition[],
  currentByArea: ReadonlyMap<string, NormalizedWeatherAlert[]> = new Map(),
  context: { locale?: WeatherMapLocale } = {},
): Promise<{ taskId: string; inserted: boolean }> {
  const taskId = transitionTaskId(monitor.agent_group_id, transitions);
  if (!transitions.length || weatherMessageQueued(monitor, taskId)) return { taskId, inserted: false };
  const providers = new Map(monitor.areas.map((a) => [a.area_name, a.provider]));
  const notes = await warningForecastNotes(monitor, transitions, context.locale ?? 'zh-CN');
  const text = renderWeatherChanges(transitions, providers, notes);
  const localAreas = new Set(
    transitions
      .filter((t) => [t.current, t.previous].some((a) => a && (a.coverage ?? 'local') === 'local'))
      .map((t) => t.areaName),
  );
  const images = [];
  for (const areaName of localAreas) {
    const changes = transitions.filter((t) => t.areaName === areaName);
    const area = monitor.areas.find((a) => a.area_name === areaName);
    if (area) {
      try {
        const image = await renderWeatherMap({
          locale: context.locale,
          area,
          mode: 'current',
          alerts: currentByArea.get(areaName) ?? changes.flatMap((c) => (c.current ? [c.current] : [])),
          observedAt: changes[0].detectedAt,
        });
        images.push(image);
        recordWeatherJobResult(mapJob(monitor, area), 'render current warning map', null);
      } catch (error) {
        recordWeatherJobResult(mapJob(monitor, area), 'render current warning map', error);
        log.warn('Weather map unavailable; sending concise warning facts', {
          areaName,
          alertCount: changes.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  queueWeatherMessage(monitor, taskId, text, images);
  mirrorWeatherToWechat(monitor, {
    scope: 'alert',
    sourceId: taskId,
    plainText: () => renderWeatherChanges(transitions, providers, notes, 'plain'),
    files: images,
  });
  return { taskId, inserted: true };
}

async function digestPlace(
  monitor: WeatherAlertMonitor,
  area: WeatherAlertSubscriptionRow,
  observedAt: string,
  now: number,
): Promise<{ place: DigestPlace; alerts: NormalizedWeatherAlert[]; facts: DigestCandidateInput; data: DigestData }> {
  const current = readFreshWeatherAlertAreaState(monitor.agent_group_id, area.area_name);
  const alerts = (current?.state.alerts ?? []).filter((alert) => (alert.coverage ?? 'local') === 'local');
  const focus = await focusPlace(area);
  const timeZone = areaTimeZone(area);
  const date = weatherForecastDate(observedAt, timeZone);
  const data = await readDigestData(focus, timeZone, date, now);
  const yesterday = readDigestDays(monitor.agent_group_id, area.area_name, shiftDate(date, -1), shiftDate(date, -1))[0];
  const periods = data.today.periods;
  return {
    data,
    facts: {
      warnings: alerts.map(warningName),
      today: data.today,
      tomorrow: data.tomorrow,
      yesterdayHighC: yesterday?.highC ?? null,
      now,
    },
    place: {
      name: shortWeatherPlaceName(area.area_name),
      timeZone,
      date,
      warnings: alerts.map((alert) => ({
        label: warningName(alert),
        provider: alert.sourceProvider ?? area.provider,
        type: alert.type ?? null,
        level: alert.level ?? null,
      })),
      warningsUnknown: !current,
      rain: data.today.rain,
      lines: [],
      aqi: data.today.aqi,
      periods,
    },
    alerts,
  };
}

export { shiftDate };

function missingText(parts: readonly DigestPart[], locale: WeatherMapLocale): string {
  const items = parts
    .map((part) => pushText(message(`weatherPush.part.${part}`, {}), locale))
    .join(pushText(message('weatherPush.partSeparator', {}), locale));
  return pushText(message('weatherPush.dataMissing', { items }), locale);
}

function digestCaption(
  entries: ReadonlyArray<{ place: DigestPlace; alerts: readonly NormalizedWeatherAlert[]; data: DigestData }>,
  locale: WeatherMapLocale,
  format: WeatherTextFormat = 'markdown',
): string {
  const line = (place: string, text: string) =>
    pushText(message('weatherPush.placeLine', { place, line: text }), locale);
  const warnings = entries.flatMap(({ place, alerts }) =>
    alerts.map((alert) => line(place.name, linkedWarningName(alert, format))),
  );
  const said = entries.flatMap(({ place }) =>
    place.lines.filter((l) => l.kind !== 'warning').map((l) => line(place.name, l.sentence)),
  );
  const missing = entries.flatMap(({ place, data }) => [
    ...(place.warningsUnknown ? [line(place.name, pushText(message('weatherPush.warningsUnknown', {}), locale))] : []),
    ...(data.missing.length ? [line(place.name, missingText(data.missing, locale))] : []),
  ]);
  return [...warnings, ...said, ...missing].join(FACT_BREAK[format]);
}

export async function enqueueWeatherDailySummary(
  monitor: WeatherAlertMonitor,
  localDate: string,
  context: { locale?: WeatherMapLocale } = {},
): Promise<{ taskId: string; inserted: boolean }> {
  const taskId =
    'weather-daily-' +
    createHash('sha256')
      .update(monitor.agent_group_id + '\0' + localDate)
      .digest('hex')
      .slice(0, 24);
  if (weatherMessageQueued(monitor, taskId)) return { taskId, inserted: false };
  const locale = context.locale ?? 'zh-CN';
  const observedAt = monitor.last_success_at ?? new Date().toISOString();
  const now = Date.now();
  try {
    const entries = await Promise.all(monitor.areas.map((area) => digestPlace(monitor, area, observedAt, now)));
    const places = entries.map((entry) => entry.place);
    if (places.length === 0) return { taskId, inserted: false };
    const editorPlaces = entries.map(({ place, facts }) => ({
      name: place.name,
      candidates: digestCandidates(facts, locale),
    }));
    const edited = await editDigest(weatherHost().models, monitor.agent_group_id, {
      places: editorPlaces,
      locale,
    });
    edited.forEach((result, i) => {
      places[i].lines = result.lines;
    });
    const images = [];
    for (const group of groupDigestPlaces(places, locale))
      images.push(await renderWeatherDigestImage(weatherDigestHtml(group, locale), locale, observedAt));
    queueWeatherMessage(monitor, taskId, digestCaption(entries, locale), images);
    mirrorWeatherToWechat(monitor, {
      scope: 'digest',
      sourceId: taskId,
      plainText: () => digestCaption(entries, locale, 'plain'),
      files: images,
    });
    const sentAt = new Date(now).toISOString();
    entries.forEach(({ place, data }) => {
      for (const part of DIGEST_PARTS) recordDigestReadResult(place.name, part, data.errors[part] ?? null, sentAt);
    });
    monitor.areas.forEach((area, i) => {
      const { high, low } = {
        high: Math.max(...places[i].periods.map((p) => p.highC)),
        low: Math.min(...places[i].periods.map((p) => p.lowC)),
      };
      recordDigestDay({
        agentGroupId: monitor.agent_group_id,
        areaName: area.area_name,
        localDate: places[i].date,
        highC: high,
        lowC: low,
        lines: places[i].lines.map((l) => ({ kind: l.kind, day: l.day, text: l.sentence })),
        writtenBy: edited[i].writtenBy,
        messageId: taskId,
        sentAt,
      });
    });
    monitor.areas.forEach((area, i) => {
      const rain = places[i].rain;
      if (!rain || 'kind' in rain || !places[i].lines.some((l) => l.kind === 'rain' && l.day === 'today')) return;
      recordRainNotice({
        agentGroupId: monitor.agent_group_id,
        areaName: area.area_name,
        localDate,
        kind: 'digest',
        messageId: taskId,
        startAt: rain.startAt,
        endAt: rain.endAt,
        mm: rain.totalMm,
        peakMm: rain.peakMm,
        maxProbability: rain.maxProbability,
        sentAt,
      });
    });
    return { taskId, inserted: true };
  } catch (error) {
    log.warn('Weather digest unavailable; retrying next tick', {
      areaCount: monitor.areas.length,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new Error('Daily weather digest is incomplete', { cause: error });
  }
}

export async function deliverWeatherOutageNotice(
  monitor: WeatherAlertMonitor,
  failureStartedAt: string,
  queueNotice: (text: string, id: string) => void = queueAdminNotice,
): Promise<void> {
  const messageId = `weather-outage-${createHash('sha256')
    .update(`${monitor.agent_group_id}\0${failureStartedAt}`)
    .digest('hex')
    .slice(0, 24)}`;
  queueNotice(
    `**⚠️ 天气预警巡检已连续约 ${monitor.outage_after_minutes} 分钟无法取得可信官方数据。**` +
      `\n\n开始时间：${failureStartedAt.slice(0, 16).replace('T', ' ')}（UTC）\n系统会继续每 15 分钟重试；恢复前不会把旧预警误报为解除。`,
    messageId,
  );
}
