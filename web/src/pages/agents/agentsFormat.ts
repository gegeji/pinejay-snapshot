import { parseRuntimeTimestamp } from '../../lib/format';
import type { useMessage } from '../../i18n';
import { clockText } from '../sessions/clock';

type MessageRenderer = ReturnType<typeof useMessage>;

const pad = (value: number) => String(value).padStart(2, '0');

function dayOffset(date: Date, now: Date): number {
  const start = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  return Math.round((start(now) - start(date)) / (24 * 60 * 60 * 1000));
}

export function shortWhen(value: string | null | undefined, m: MessageRenderer, now = new Date()): string | null {
  if (!value) return null;
  const date = parseRuntimeTimestamp(value);
  if (!date) return value;
  const offset = dayOffset(date, now);
  if (offset === 0) return clockText(date);
  if (offset === 1) return m({ key: 'agents.time.yesterdayShort', params: {} });
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function dayAndClock(
  value: string | null | undefined,
  m: MessageRenderer,
  options: { seconds?: boolean; now?: Date } = {},
): string | null {
  if (!value) return null;
  const date = parseRuntimeTimestamp(value);
  if (!date) return value;
  const clock = clockText(date, options.seconds);
  const offset = dayOffset(date, options.now ?? new Date());
  if (offset === 0) return m({ key: 'agents.time.today', params: { time: clock } });
  if (offset === 1) return m({ key: 'agents.time.yesterday', params: { time: clock } });
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

export function calendarDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = parseRuntimeTimestamp(value);
  if (!date) return value;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function durationText(ms: number | null | undefined, m: MessageRenderer): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 1) return m({ key: 'agents.duration.underSecond', params: {} });
  if (totalSeconds < 60) return m({ key: 'agents.duration.seconds', params: { s: totalSeconds } });
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return m({ key: 'agents.duration.minutes', params: { min: minutes, s: totalSeconds % 60 } });
  return m({ key: 'agents.duration.hours', params: { h: Math.floor(minutes / 60), min: minutes % 60 } });
}

export function isToday(value: string | null | undefined, now = new Date()): boolean {
  if (!value) return false;
  const date = parseRuntimeTimestamp(value);
  return date !== null && dayOffset(date, now) === 0;
}
