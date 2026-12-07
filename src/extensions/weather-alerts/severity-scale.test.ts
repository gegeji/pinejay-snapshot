import { expect, it } from 'vitest';
import { warningSeverity } from './assets/visuals.mjs';
import { shouldNotifyTransition } from './worker.js';
import type { NormalizedWeatherAlert, WeatherAlertTransition } from './types.js';

it('keeps official China colors and uses outlined attention for white and blue', () => {
  for (const level of ['白色', '蓝色']) {
    expect(warningSeverity({ provider: 'china-weather', type: '台风', level })).toMatchObject({
      rank: 1,
      state: 'notice',
      color: 'transparent',
      ink: '#777C87',
    });
  }
  for (const [level, color] of [
    ['黄色', '#F4D35E'],
    ['橙色', '#F39A47'],
    ['红色', '#D94B45'],
  ]) {
    expect(warningSeverity({ provider: 'china-weather', type: '暴雨', level }).color).toBe(color);
  }
});

it('normalizes CAP, Japanese levels and Canadian colors into the same four bands', () => {
  const colors = ['transparent', '#F4D35E', '#F39A47', '#D94B45'];
  for (const provider of ['nws', 'meteoalarm']) {
    expect(
      ['Minor', 'Moderate', 'Severe', 'Extreme'].map((level) => warningSeverity({ provider, level }).color),
    ).toEqual(colors);
  }
  expect(
    ['注意報', '警報', '危険警報', '特別警報'].map((level) => warningSeverity({ provider: 'jma', level }).color),
  ).toEqual(colors);
  expect(
    ['レベル2', 'レベル3', 'レベル4', 'レベル5'].map((level) => warningSeverity({ provider: 'jma', level }).color),
  ).toEqual(colors);
  expect(['yellow', 'orange', 'red'].map((level) => warningSeverity({ provider: 'msc', level }).color)).toEqual(
    colors.slice(1),
  );
  expect(warningSeverity({ provider: 'jma', level: 'レベル1' }).color).toBe(colors[0]);
  expect(
    ['WASPADA', 'BURUK', 'BAHAYA'].map((level) => warningSeverity({ provider: 'met-malaysia', level }).color),
  ).toEqual(colors.slice(1));
  expect(['주의보', '경보', '중대경보'].map((level) => warningSeverity({ provider: 'kma-web', level }).color)).toEqual(
    colors.slice(1),
  );
  expect(warningSeverity({ provider: 'nws', level: null }).state).toBe('unknown');
});

it('notifies nearby orange and red while following already-notified yellow risks to clearance', () => {
  const alert = {
    areaName: '番禺区',
    type: '暴雨',
    level: '黄色',
    coverage: 'nearby',
    notificationSent: false,
  } as NormalizedWeatherAlert;
  const transition = {
    areaName: '南沙区',
    kind: 'issued',
    current: alert,
    previous: null,
    detectedAt: '2026-09-14T14:00:00Z',
  } as WeatherAlertTransition;
  expect(shouldNotifyTransition(transition, 'china-weather')).toBe(false);
  for (const level of ['橙色', '红色'])
    expect(shouldNotifyTransition({ ...transition, current: { ...alert, level } }, 'china-weather')).toBe(true);
  expect(
    shouldNotifyTransition(
      { ...transition, kind: 'cleared', current: null, previous: { ...alert, notificationSent: true } },
      'china-weather',
    ),
  ).toBe(true);
  expect(shouldNotifyTransition({ ...transition, current: { ...alert, coverage: 'local' } }, 'china-weather')).toBe(
    true,
  );
});
