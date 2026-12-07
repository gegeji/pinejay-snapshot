import { describe, expect, it } from 'vitest';
import { signalsForDate } from './digest-signals.js';
import type { PlaceHourly } from './place-forecast.js';

function forecast(
  fill: (localHour: number, localDate: string) => [number | null, number | null, number | null],
): PlaceHourly {
  const hours = Array.from({ length: 48 }, (_, i) =>
    new Date(Date.parse('2026-11-13T01:00:00Z') + i * 3_600_000).toISOString(),
  );
  const values = hours.map((h) => {
    const start = new Date(Date.parse(h) - 3_600_000 + 8 * 3_600_000);
    return fill(start.getUTCHours(), start.toISOString().slice(0, 10));
  });
  const none = hours.map(() => null);
  return {
    hours,
    temperatureC: none,
    code: none,
    isDay: hours.map(() => true),
    precipitationMm: none,
    precipitationProbability: none,
    uvIndex: values.map((v) => v[0]),
    gustKmh: values.map((v) => v[1]),
    visibilityM: values.map((v) => v[2]),
    source: 'qweather',
    readAt: '2026-11-13T00:10:00Z',
  };
}

describe('signalsForDate', () => {
  it('takes the highest UV and gust of the day and the lowest visibility of 06 to 10 local, per local date', () => {
    const data = forecast((hour, date) => [
      date === '2026-11-14' && hour === 12 ? 9 : 3,
      date === '2026-11-13' && hour === 15 ? 52 : 20,
      date === '2026-11-14' && hour === 7 ? 600 : hour === 11 ? 300 : 15000,
    ]);
    expect(signalsForDate(data, '2026-11-13', 'Asia/Shanghai')).toEqual({
      uvIndexMax: 3,
      gustMaxKmh: 52,
      morningVisibilityMinM: 15000,
    });
    expect(signalsForDate(data, '2026-11-14', 'Asia/Shanghai')).toEqual({
      uvIndexMax: 9,
      gustMaxKmh: 20,
      morningVisibilityMinM: 600,
    });
  });

  it('is null when the forecast has none of the three for that date', () => {
    expect(
      signalsForDate(
        forecast(() => [null, null, null]),
        '2026-11-13',
        'Asia/Shanghai',
      ),
    ).toBeNull();
    expect(
      signalsForDate(
        forecast(() => [1, 1, 1]),
        '2026-11-20',
        'Asia/Shanghai',
      ),
    ).toBeNull();
  });
});
