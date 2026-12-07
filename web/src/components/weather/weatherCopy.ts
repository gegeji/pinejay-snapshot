import { message } from '../../../../src/shared/i18n/messages';
import {
  airLevel,
  localParts,
  type NowcastSummary,
  type RainConclusion,
} from '../../../../src/shared/contracts/shared/weather-outlook';
import type { useMessage } from '../../i18n';
import { weatherKindMessage } from './WeatherIcon';
import type { ScrubStep } from './weatherModel';

export type Msg = ReturnType<typeof useMessage>;

export function mmText(mm: number | null): string {
  if (mm === null || !Number.isFinite(mm)) return '–';
  if (mm <= 0) return '0';
  return String(Math.max(0.1, Math.round(mm * 10) / 10));
}

export function percentText(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '–' : `${Math.round(value)}`;
}

export const temp = (value: number | null | undefined) =>
  value === null || value === undefined || !Number.isFinite(value) ? '–' : `${Math.round(value)}°`;

export function momentText(m: Msg, dayOffset: number, hour: number): string {
  const key =
    dayOffset <= 0
      ? 'weatherPanel.moment.today'
      : dayOffset === 1
        ? 'weatherPanel.moment.tomorrow'
        : 'weatherPanel.moment.dayAfter';
  return m(message(key, { hour: String(hour) }));
}

export function stepLabel(m: Msg, step: ScrubStep): string {
  if (step.at === null) return m(message('weatherPanel.now', {}));
  if (step.localHour === 0 && step.dayOffset > 0)
    return m(
      step.dayOffset === 1
        ? message('weatherPanel.tomorrowHour', { hour: '0' })
        : message('weatherPanel.dayAfterHour', { hour: '0' }),
    );
  return m(message('weatherPanel.hour', { hour: String(step.localHour) }));
}

export function conclusionText(m: Msg, conclusion: RainConclusion): { title: string; chance: string | null } | null {
  if (conclusion.kind === 'unknown') return null;
  const chance =
    conclusion.maxProbability === null
      ? null
      : m(message('weatherPanel.conclusion.chance', { chance: percentText(conclusion.maxProbability) }));
  if (conclusion.kind === 'dry') return { title: m(message('weatherPanel.conclusion.dry', {})), chance };
  const params = { from: String(conclusion.fromHour), to: String(conclusion.toHour), mm: mmText(conclusion.totalMm) };
  return { title: m(message(`weatherPanel.conclusion.${conclusion.period}`, params)), chance };
}

export function nowcastSentence(m: Msg, summary: NowcastSummary, timeZone: string): string | null {
  if (summary.kind === 'unknown') return null;
  if (summary.kind === 'dry') return m(message('weatherPanel.nowcast.dry', {}));
  if (summary.minutesUntil === 0) return m(message('weatherPanel.nowcast.rainingNow', {}));
  const { hour, minute } = localParts(summary.startAt, timeZone);
  return m(message('weatherPanel.nowcast.rain', { hour: String(hour), minute: String(minute).padStart(2, '0') }));
}

export function conditionWord(m: Msg, kind: string): string {
  return m(weatherKindMessage('conditions', kind));
}

export function airLevelWord(m: Msg, aqi: number): string {
  return m(message(`weatherPanel.air.level.${airLevel(aqi)}`, {}));
}
