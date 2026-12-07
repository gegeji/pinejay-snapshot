import { getWeatherNeighborhood } from './map-geography.js';
import type { WeatherMapPlace } from './map-types.js';
import type { WeatherAlertSubscriptionRow } from './types.js';

export function areaTimeZone(area: WeatherAlertSubscriptionRow): string {
  return area.time_zone ?? (area.provider === 'china-weather' ? 'Asia/Shanghai' : 'UTC');
}

export async function focusPlace(area: WeatherAlertSubscriptionRow): Promise<WeatherMapPlace> {
  if (area.latitude !== null && area.longitude !== null)
    return {
      id: area.area_name,
      name: area.area_name,
      fullName: area.area_name,
      latitude: area.latitude,
      longitude: area.longitude,
      focus: true,
      source: 'registered-weather-location',
    };
  return (await getWeatherNeighborhood(area)).focus;
}
