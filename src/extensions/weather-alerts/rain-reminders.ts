import { createHash } from 'node:crypto';
import { message } from '../../shared/i18n/messages.js';
import type { WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import { log } from '../../shared/log.js';
import { warningKind } from './assets/visuals.mjs';
import { queueWeatherMessage, weatherMessageQueued } from './delivery.js';
import { shortWeatherPlaceName } from './map-coverage.js';
import { chanceClause, mmText, pushText } from './push-copy.js';
import { areaTimeZone, focusPlace } from './push-places.js';
import {
  fetchPlaceRain,
  reminderDecision,
  reminderWindows,
  type PlaceRainForecast,
  type ReminderWindow,
} from './rain-outlook.js';
import {
  readFreshWeatherAlertAreaState,
  readRainNotices,
  recordRainNotice,
  recordRainNoticeRead,
  type RainNoticeRow,
} from './store.js';
import type { WeatherAlertMonitor, WeatherAlertSubscriptionRow } from './types.js';

export const RAIN_WARNING_KINDS: ReadonlySet<string> = new Set([
  'heavy-rain',
  'rain',
  'thunderstorm',
  'thunder-hail',
  'typhoon',
]);

export const REMINDERS_PER_PLACE = 2;
export const REMINDERS_PER_GROUP = 3;

function hasRainWarning(monitor: WeatherAlertMonitor, area: WeatherAlertSubscriptionRow): boolean {
  const alerts = readFreshWeatherAlertAreaState(monitor.agent_group_id, area.area_name)?.state.alerts ?? [];
  return alerts.some(
    (alert) =>
      (alert.coverage ?? 'local') === 'local' && RAIN_WARNING_KINDS.has(warningKind(alert.type || alert.headline)),
  );
}

function recordReads(rows: readonly RainNoticeRow[], forecast: PlaceRainForecast, nowMs: number, at: string): void {
  for (const row of rows) {
    const startAt = Date.parse(row.start_at);
    const endAt = Date.parse(row.end_at);
    if (row.kind !== 'reminder' || endAt <= nowMs) continue;
    const mm = forecast.hours.reduce((total, iso, i) => {
      const hourEnd = Date.parse(iso);
      return i > 0 && hourEnd > Math.max(startAt, nowMs) && hourEnd <= endAt ? total + (forecast.mm[i] ?? 0) : total;
    }, 0);
    recordRainNoticeRead(row.id, at, Math.round(mm * 100) / 100);
  }
}

interface Reminder {
  area: WeatherAlertSubscriptionRow;
  place: string;
  window: ReminderWindow;
  decision: 'first' | 'heavier';
}

function reminderText(reminders: readonly Reminder[], locale: WeatherMapLocale): string {
  const hours = (w: ReminderWindow) => ({ from: String(w.from), to: String(w.to) });
  if (reminders.length === 1) {
    const [{ place, window: w, decision }] = reminders;
    const chance = chanceClause(w.maxProbability, locale);
    const heavier = decision === 'heavier';
    const title = pushText(
      message(heavier ? 'weatherPush.reminderHeavierTitle' : 'weatherPush.reminderTitle', { place, ...hours(w) }),
      locale,
    );
    const detail = heavier
      ? message('weatherPush.reminderHeavierDetail', { mm: mmText(w.mm), peak: mmText(w.peakMm), chance })
      : message('weatherPush.reminderDetail', { mm: mmText(w.mm), chance });
    return `**${title}**  \n${pushText(detail, locale)}`;
  }
  const title = pushText(message('weatherPush.reminderManyTitle', { count: String(reminders.length) }), locale);
  const lines = reminders.map(({ place, window: w }) =>
    pushText(
      message('weatherPush.reminderManyLine', {
        place,
        ...hours(w),
        mm: mmText(w.mm),
        chance: chanceClause(w.maxProbability, locale),
      }),
      locale,
    ),
  );
  return [`**${title}**`, ...lines].join('  \n');
}

export async function enqueueWeatherRainReminders(
  monitor: WeatherAlertMonitor,
  localDate: string,
  options: { now?: Date; fetchHttp?: typeof fetch; locale?: WeatherMapLocale } = {},
): Promise<{ taskId: string; inserted: boolean } | null> {
  const nowDate = options.now ?? new Date();
  const nowMs = nowDate.getTime();
  const at = nowDate.toISOString();
  const notices = readRainNotices(monitor.agent_group_id, localDate);
  const reminderRows = notices.filter((n) => n.kind === 'reminder');
  const sentMessages = new Set(reminderRows.map((n) => n.message_id)).size;
  const reminders: Reminder[] = [];
  for (const area of monitor.areas) {
    const own = notices.filter((n) => n.area_name === area.area_name);
    let windows: ReminderWindow[];
    try {
      const place = await focusPlace(area);
      const forecast = await fetchPlaceRain(place, { fetchHttp: options.fetchHttp, now: nowMs });
      recordReads(own, forecast, nowMs, at);
      windows = reminderWindows(forecast, nowMs, areaTimeZone(area));
    } catch (error) {
      log.warn('Weather rain reminder skipped a place', {
        areaName: area.area_name,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (sentMessages >= REMINDERS_PER_GROUP) continue;
    if (own.filter((n) => n.kind === 'reminder').length >= REMINDERS_PER_PLACE) continue;
    if (windows.length === 0 || hasRainWarning(monitor, area)) continue;
    const said = own.map((n) => ({
      kind: n.kind,
      startAt: Date.parse(n.start_at),
      endAt: Date.parse(n.end_at),
      peakMm: n.peak_mm,
    }));
    for (const window of windows) {
      const decision = reminderDecision(window, said);
      if (!decision) continue;
      reminders.push({ area, place: shortWeatherPlaceName(area.area_name), window, decision });
      break;
    }
  }
  if (reminders.length === 0) return null;
  const taskId =
    'weather-rain-' +
    createHash('sha256')
      .update(
        JSON.stringify([
          monitor.agent_group_id,
          localDate,
          reminders.map((r) => [r.area.area_name, r.window.startAt, r.decision]),
        ]),
      )
      .digest('hex')
      .slice(0, 24);
  const inserted = !weatherMessageQueued(monitor, taskId);
  if (inserted) queueWeatherMessage(monitor, taskId, reminderText(reminders, options.locale ?? 'zh-CN'));
  for (const { area, window } of reminders)
    recordRainNotice({
      agentGroupId: monitor.agent_group_id,
      areaName: area.area_name,
      localDate,
      kind: 'reminder',
      messageId: taskId,
      startAt: window.startAt,
      endAt: window.endAt,
      mm: window.mm,
      peakMm: window.peakMm,
      maxProbability: window.maxProbability,
      sentAt: at,
    });
  return { taskId, inserted };
}
