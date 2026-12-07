import { useLocale, useMessage } from '../i18n';
import {
  formatAbsoluteTime,
  formatShortDate,
  formatWhen,
  parseRuntimeTimestamp,
  formatCompactNumber,
  formatExactNumber,
  formatCost,
  formatShanghaiDateTime,
} from '../lib/format';
import { formatNumber } from '../../../src/shared/i18n/format';

export function useRuntimeFormat() {
  const locale = useLocale();
  const m = useMessage();
  return {
    number: (value: number) => formatNumber(value, locale),
    compact: formatCompactNumber,
    exact: (value: number | null | undefined) => formatExactNumber(value, locale),
    cost: (usd: number | null | undefined, estimated = false) => formatCost(usd, estimated, m),
    shanghai: (value: string) => formatShanghaiDateTime(value, locale),
    absolute: (value: string | null | undefined) => formatAbsoluteTime(value, locale),
    shortDate: (value: string | null | undefined) => formatShortDate(value, locale),
    when: (value: string | null | undefined, now = new Date()) => formatWhen(value, now, locale),
    relative(value: string | null | undefined, now = Date.now()): string {
      if (!value) return '—';
      const date = parseRuntimeTimestamp(value);
      if (!date) return value;
      const minutes = Math.max(0, Math.floor((now - date.getTime()) / 60_000));
      if (minutes < 1) return m({ key: 'time.justNow', params: {} });
      if (minutes < 60) return m({ key: 'time.minutesAgo', params: { n: minutes } });
      const hours = Math.floor(minutes / 60);
      return hours < 24
        ? m({ key: 'time.hoursAgo', params: { n: hours } })
        : m({ key: 'time.daysAgo', params: { n: Math.floor(hours / 24) } });
    },
  };
}
