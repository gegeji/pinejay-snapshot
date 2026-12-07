import { describe, expect, it } from 'vitest';

import { formatDayTime } from './format';

describe('formatDayTime', () => {
  const now = new Date(2026, 10, 1, 12, 0, 0);

  it('says today and yesterday with the clock time, in the language asked for', () => {
    const today = new Date(2026, 10, 1, 9, 5).toISOString();
    const yesterday = new Date(2026, 9, 31, 22, 1).toISOString();
    expect(formatDayTime(today, now, 'zh-CN')).toBe('今天 09:05');
    expect(formatDayTime(yesterday, now, 'zh-CN')).toBe('昨天 22:01');
    expect(formatDayTime(today, now, 'en')).toBe('today 09:05');
  });

  it('falls back to month-day, and adds the year once it differs', () => {
    expect(formatDayTime(new Date(2026, 9, 3, 4, 0).toISOString(), now, 'zh-CN')).toBe('10-03');
    expect(formatDayTime(new Date(2025, 0, 2, 4, 0).toISOString(), now, 'zh-CN')).toBe('2025-01-02');
  });

  it('echoes an empty or unreadable value instead of inventing a date', () => {
    expect(formatDayTime(null, now, 'zh-CN')).toBe('—');
    expect(formatDayTime('not a date', now, 'zh-CN')).toBe('not a date');
  });
});
