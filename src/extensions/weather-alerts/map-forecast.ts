import { fetchQWeatherPeriods } from './qweather-source.js';
import type { WeatherMapPeriod, WeatherMapPlace } from './map-types.js';

export function weatherForecastDate(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(instant),
  );
}

export async function fetchMapPeriodForecast(
  places: readonly WeatherMapPlace[],
  date: string,
  timeZone: string,
  options: Parameters<typeof fetchQWeatherPeriods>[3] = {},
): Promise<Map<string, WeatherMapPeriod[]>> {
  const forecasts = await fetchQWeatherPeriods(places, date, timeZone, options);
  return new Map(
    [...forecasts].map(([id, periods]) => [
      id,
      periods.map((period) => ({
        ...period,
        label: period.key === 'day' ? '白天' : '夜间',
        hours: (Date.parse(period.endAt) - Date.parse(period.startAt)) / 3600000,
      })),
    ]),
  );
}
