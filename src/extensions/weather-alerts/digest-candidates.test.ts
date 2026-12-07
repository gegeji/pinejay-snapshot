import { describe, expect, it } from 'vitest';
import { beaufortForce, digestCandidates, type DigestCandidateInput } from './digest-candidates.js';
import type { DigestDay } from './digest-data.js';
import { rejectSentence } from './digest-editor.js';
import type { WeatherMapPeriod } from './map-types.js';

const NOW = Date.parse('2026-11-13T00:10:00Z');

function periods(
  high: number,
  low: number,
  dayCode = '101',
  nightCode = '151',
  date = '2026-11-13',
): WeatherMapPeriod[] {
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return [
    {
      key: 'day',
      label: '白天',
      startAt: `${date}T08:00:00+08:00`,
      endAt: `${date}T20:00:00+08:00`,
      lowC: low + 2,
      highC: high,
      conditionCode: dayCode,
      conditionText: '多云',
      hours: 12,
    },
    {
      key: 'night',
      label: '夜间',
      startAt: `${date}T20:00:00+08:00`,
      endAt: `${next}T08:00:00+08:00`,
      lowC: low,
      highC: high - 3,
      conditionCode: nightCode,
      conditionText: '多云',
      hours: 12,
    },
  ];
}

const day = (over: Partial<DigestDay> = {}, date = '2026-11-13'): DigestDay => ({
  date,
  periods: periods(27, 20, '101', '151', date),
  rain: { kind: 'dry' },
  aqi: 40,
  signals: { uvIndexMax: 5, gustMaxKmh: 20, morningVisibilityMinM: 15000 },
  ...over,
});
const rainWindow = (from: number, to: number, totalMm: number) => ({
  startAt: 0,
  endAt: 0,
  from,
  to,
  totalMm,
  maxProbability: 90,
  peakMm: 3,
});

const quiet: DigestCandidateInput = { warnings: [], today: day(), tomorrow: null, yesterdayHighC: 26, now: NOW };
const list = (input: Partial<DigestCandidateInput>) => digestCandidates({ ...quiet, ...input }, 'zh-CN');
const kinds = (input: Partial<DigestCandidateInput>) => list(input).map((c) => `${c.day}:${c.kind}`);

describe('digestCandidates: today', () => {
  it('lists nothing on a quiet day', () => {
    expect(kinds({})).toEqual([]);
  });

  it('applies each threshold at its boundary', () => {
    expect(kinds({ yesterdayHighC: 33 })).toEqual(['today:cooling']);
    expect(kinds({ yesterdayHighC: 32 })).toEqual([]);
    expect(kinds({ today: day({ periods: periods(27, 5) }) })).toEqual(['today:cooling']);
    expect(kinds({ today: day({ periods: periods(35, 20) }), yesterdayHighC: 34 })).toEqual(['today:warming']);
    expect(kinds({ yesterdayHighC: 21 })).toEqual(['today:warming']);
    expect(kinds({ today: day({ aqi: 101 }) })).toEqual(['today:air']);
    expect(kinds({ today: day({ aqi: 100 }) })).toEqual([]);
    expect(kinds({ today: day({ signals: { uvIndexMax: 8, gustMaxKmh: 39, morningVisibilityMinM: 999 } }) })).toEqual([
      'today:uv',
      'today:wind',
      'today:fog',
    ]);
  });

  it('keeps every candidate, with no cap per place', () => {
    const all = list({
      warnings: ['暴雨黄色预警'],
      today: day({
        rain: rainWindow(13, 21, 38),
        aqi: 157,
        signals: { uvIndexMax: 2, gustMaxKmh: 40, morningVisibilityMinM: 800 },
      }),
      yesterdayHighC: 34,
    });
    expect(all.map((c) => c.kind)).toEqual(['warning', 'rain', 'cooling', 'air', 'wind', 'fog']);
  });

  it('leaves the UV line out when rain covers the middle of the day', () => {
    expect(
      kinds({
        today: day({
          rain: rainWindow(11, 15, 6),
          signals: { uvIndexMax: 10, gustMaxKmh: 0, morningVisibilityMinM: 20000 },
        }),
      }),
    ).toEqual(['today:rain']);
  });

  it('says the rain the day and night forecast shows when the hourly rain is missing or dry', () => {
    const rainyDay = periods(27, 20, '305', '151');
    for (const rain of [null, { kind: 'dry' as const }]) {
      const [line] = list({ today: day({ rain, periods: rainyDay }) });
      expect(line).toEqual(expect.objectContaining({ kind: 'rain', day: 'today', sentence: '白天有雨，记得带伞' }));
    }
    const later = Date.parse('2026-11-13T13:00:00Z');
    expect(kinds({ today: day({ rain: null, periods: rainyDay }), now: later })).toEqual([]);
  });
});

describe('digestCandidates: tomorrow', () => {
  const tomorrow = (over: Partial<DigestDay> = {}) => day(over, '2026-11-14');

  it('says heavy rain or thunder tomorrow ahead, and nothing for a light shower', () => {
    expect(kinds({ tomorrow: tomorrow({ rain: rainWindow(8, 20, 44) }) })).toEqual(['tomorrow:rain']);
    expect(list({ tomorrow: tomorrow({ rain: rainWindow(8, 20, 44) }) })[0].sentence).toBe(
      '明天 8 时至 20 时有较大的雨',
    );
    const storm = tomorrow({ rain: rainWindow(14, 18, 4), periods: periods(27, 20, '302', '151', '2026-11-14') });
    expect(list({ tomorrow: storm })[0].sentence).toBe('明天 14 时至 18 时可能有雷雨');
    expect(kinds({ tomorrow: tomorrow({ rain: rainWindow(8, 10, 3) }) })).toEqual([]);
  });

  it('says tomorrow rain even when today has rain, if tomorrow brings more', () => {
    expect(
      kinds({ today: day({ rain: rainWindow(10, 16, 10) }), tomorrow: tomorrow({ rain: rainWindow(8, 20, 44) }) }),
    ).toEqual(['today:rain', 'tomorrow:rain']);
    expect(
      kinds({ today: day({ rain: rainWindow(10, 16, 30) }), tomorrow: tomorrow({ rain: rainWindow(8, 20, 12) }) }),
    ).toEqual(['today:rain']);
  });

  it('falls back to the day and night forecast for heavy rain when the hourly rain is missing', () => {
    const heavy = tomorrow({ rain: null, periods: periods(27, 20, '307', '151', '2026-11-14') });
    const [line] = list({ tomorrow: heavy });
    expect(line).toEqual(expect.objectContaining({ kind: 'rain', day: 'tomorrow', numbers: [] }));
    expect(line.sentence).toMatch(/^明天有/);
  });

  it('does not repeat what today already says unless tomorrow is worse', () => {
    expect(kinds({ today: day({ aqi: 157 }), tomorrow: tomorrow({ aqi: 152 }) })).toEqual(['today:air']);
    expect(kinds({ today: day({ aqi: 135 }), tomorrow: tomorrow({ aqi: 160 }) })).toEqual([
      'today:air',
      'tomorrow:air',
    ]);
    expect(kinds({ tomorrow: tomorrow({ aqi: 120 }) })).toEqual(['tomorrow:air']);
  });

  it('compares tomorrow with today for swings, heat, cold, UV, wind and fog', () => {
    expect(kinds({ tomorrow: tomorrow({ periods: periods(20, 15, '101', '151', '2026-11-14') }) })).toEqual([
      'tomorrow:cooling',
    ]);
    expect(kinds({ tomorrow: tomorrow({ periods: periods(36, 25, '101', '151', '2026-11-14') }) })).toEqual([
      'tomorrow:warming',
    ]);
    expect(kinds({ tomorrow: tomorrow({ periods: periods(25, 4, '101', '151', '2026-11-14') }) })).toEqual([
      'tomorrow:cooling',
    ]);
    expect(
      kinds({ tomorrow: tomorrow({ signals: { uvIndexMax: 9, gustMaxKmh: 55, morningVisibilityMinM: 500 } }) }),
    ).toEqual(['tomorrow:uv', 'tomorrow:wind', 'tomorrow:fog']);
    expect(
      kinds({
        today: day({ signals: { uvIndexMax: 9, gustMaxKmh: 55, morningVisibilityMinM: 500 } }),
        tomorrow: tomorrow({ signals: { uvIndexMax: 9, gustMaxKmh: 55, morningVisibilityMinM: 500 } }),
      }),
    ).toEqual(['today:uv', 'today:wind', 'today:fog']);
  });

  it('writes every locale, and each tomorrow sentence names tomorrow', () => {
    const input = {
      ...quiet,
      yesterdayHighC: 35,
      tomorrow: tomorrow({ rain: rainWindow(8, 20, 44), aqi: 160 }),
    };
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      const all = digestCandidates(input, locale);
      expect(all.map((c) => `${c.day}:${c.kind}`)).toEqual(['today:cooling', 'tomorrow:rain', 'tomorrow:air']);
      for (const c of all) expect(rejectSentence(c.sentence, c, [], locale)).toBeNull();
    }
  });

  it('counts gusts in Beaufort force', () => {
    expect([38, 39, 49, 50, 61, 62, 120].map(beaufortForce)).toEqual([5, 6, 6, 7, 7, 8, 12]);
  });
});

describe('rejectSentence', () => {
  const [cooling] = digestCandidates({ ...quiet, yesterdayHighC: 35 }, 'zh-CN');
  const [rainTomorrow] = digestCandidates(
    { ...quiet, tomorrow: day({ rain: rainWindow(8, 20, 44) }, '2026-11-14') },
    'zh-CN',
  );
  it('accepts numbers from the candidate and rejects others', () => {
    expect(rejectSentence('比昨天冷 8°，骑车出门加件外套', cooling, ['东涌镇'], 'zh-CN')).toBeNull();
    expect(rejectSentence('比昨天冷 9°，加件外套', cooling, [], 'zh-CN')).toMatch(/number 9/);
  });
  it('rejects another place, the wrong language, the wrong day, markup and length', () => {
    expect(rejectSentence('东涌镇也冷 8°', cooling, ['东涌镇'], 'zh-CN')).toBe('names another place');
    expect(rejectSentence('8° colder, take a coat', cooling, [], 'zh-CN')).toBe('wrong language');
    expect(rejectSentence('明天冷 8°', cooling, [], 'zh-CN')).toBe('wrong day');
    expect(rejectSentence('8 时到 20 时雨很大，带伞', rainTomorrow, [], 'zh-CN')).toBe('wrong day');
    expect(rejectSentence('冷<b>8</b>°', cooling, [], 'zh-CN')).toBe('markup or line break');
    expect(rejectSentence('冷'.repeat(41), cooling, [], 'zh-CN')).toBe('too long');
  });
});

describe('digestCandidates: day and night rain amounts', () => {
  const withRain = (mm: number | null, chance: number | null, code = '101', date = '2026-11-13') =>
    periods(27, 20, code, '151', date).map((p, i) =>
      i === 0 ? { ...p, precipitationMm: mm, precipitationProbability: chance } : p,
    );

  it("says the day period's amount when the hourly rain is missing", () => {
    const [line] = list({ today: day({ rain: null, periods: withRain(5.2, 80, '305') }) });
    expect(line).toEqual(
      expect.objectContaining({
        kind: 'rain',
        day: 'today',
        sentence: '白天有雨，记得带伞',
        detail: '白天约 5 mm，概率最高 80%',
      }),
    );
    expect(line.numbers).toEqual(expect.arrayContaining(['5', '80']));
  });

  it('counts a period with rain in it as rainy even when its icon is cloudy', () => {
    expect(kinds({ today: day({ rain: null, periods: withRain(2, 60) }) })).toEqual(['today:rain']);
    expect(kinds({ today: day({ rain: null, periods: withRain(0.4, 30) }) })).toEqual([]);
  });

  it("says tomorrow's day and night total ahead when the hourly rain is missing", () => {
    const tomorrow = day({ rain: null, periods: withRain(28, 99, '306', '2026-11-14') }, '2026-11-14');
    const [line] = list({ tomorrow });
    expect(line).toEqual(
      expect.objectContaining({ kind: 'rain', day: 'tomorrow', detail: '明天约 28 mm，概率最高 99%' }),
    );
    expect(rejectSentence(line.sentence, line, [], 'zh-CN')).toBeNull();
  });
});
