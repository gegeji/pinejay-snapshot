import { parseRuntimeTimestamp } from '../../lib/format';
import type { useMessage } from '../../i18n';

type MessageRenderer = ReturnType<typeof useMessage>;

const pad = (value: number) => String(value).padStart(2, '0');

function sameLocalDay(left: Date, right: Date): boolean {
  return left.toDateString() === right.toDateString();
}

export function clockText(date: Date, seconds = false): string {
  const base = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return seconds ? `${base}:${pad(date.getSeconds())}` : base;
}

export interface CompactInstant {
  text: string;
  today: boolean;
}

export function compactInstant(
  value: string | null | undefined,
  m: MessageRenderer,
  options: { olderWithClock?: boolean; now?: Date } = {},
): CompactInstant | null {
  if (!value) return null;
  const date = parseRuntimeTimestamp(value);
  if (!date) return { text: value, today: false };
  const now = options.now ?? new Date();
  const clock = clockText(date);
  if (sameLocalDay(date, now)) return { text: clock, today: true };
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(date, yesterday)) {
    return { text: m({ key: 'sessions.yesterday', params: { time: clock } }), today: false };
  }
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return { text: options.olderWithClock ? `${day} ${clock}` : day, today: false };
}
