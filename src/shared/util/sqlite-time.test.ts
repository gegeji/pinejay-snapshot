import { describe, expect, it } from 'vitest';

import { compareNewestFirst, parseSqliteTime, toIsoInstant } from './sqlite-time.js';

describe('parseSqliteTime', () => {
  it('reads a zone-less SQLite timestamp as UTC', () => {
    expect(parseSqliteTime('2026-05-07 16:57:38')).toBe(Date.parse('2026-05-07T16:57:38Z'));
  });

  it('reads fractional SQLite seconds', () => {
    expect(parseSqliteTime('2026-05-07 16:57:38.412')).toBe(Date.parse('2026-05-07T16:57:38.412Z'));
  });

  it('passes ISO through unchanged', () => {
    expect(parseSqliteTime('2026-05-07T16:57:38.000Z')).toBe(Date.parse('2026-05-07T16:57:38Z'));
  });

  it('returns null rather than 1970 for absent or unparseable input', () => {
    expect(parseSqliteTime(null)).toBeNull();
    expect(parseSqliteTime('')).toBeNull();
    expect(parseSqliteTime('not a time')).toBeNull();
  });
});

describe('compareNewestFirst', () => {
  it('orders mixed shapes by instant, not by separator', () => {
    const sqliteNoon = '2026-05-07 12:00:00';
    const isoMorning = '2026-05-07T09:32:00.000Z';

    expect(isoMorning.localeCompare(sqliteNoon)).toBeGreaterThan(0);
    expect(compareNewestFirst(sqliteNoon, isoMorning)).toBeLessThan(0);
  });

  it('sorts a mixed list newest-first', () => {
    const times = ['2026-05-07T09:32:00.000Z', '2026-05-07 12:00:00', '2026-05-06 23:00:00'];
    expect([...times].sort(compareNewestFirst)).toEqual([
      '2026-05-07 12:00:00',
      '2026-05-07T09:32:00.000Z',
      '2026-05-06 23:00:00',
    ]);
  });

  it('sorts unknown times last — an unknown time is not evidence of recency', () => {
    expect(compareNewestFirst(null, '2026-05-07T09:32:00.000Z')).toBeGreaterThan(0);
    expect(compareNewestFirst('2026-05-07T09:32:00.000Z', null)).toBeLessThan(0);
    expect(compareNewestFirst(null, null)).toBe(0);
  });
});

describe('toIsoInstant', () => {
  it('normalises the SQLite shape to ISO UTC', () => {
    expect(toIsoInstant('2026-05-07 16:57:38')).toBe('2026-05-07T16:57:38.000Z');
  });

  it('returns null for unparseable input', () => {
    expect(toIsoInstant('nope')).toBeNull();
  });
});
