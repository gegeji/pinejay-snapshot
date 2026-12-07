import { ProductError } from '../../shared/i18n/product-errors.js';
export function weatherMapFailureCode(error: unknown): string {
  if (error instanceof ProductError) {
    if (error.failure.code === 'weather_map_render_failed' && error.cause) return weatherMapFailureCode(error.cause);
    return 'weather-map-render-failed';
  }
  if (error instanceof Error) {
    if (error.message.includes('Weather labels could not be displayed completely'))
      return 'weather-map-labels-incomplete';
    if (error.name === 'TimeoutError' || /timeout|timed out/i.test(error.message)) return 'weather-map-timeout';
    if (/net::ERR_|fetch failed|Weather basemap could not load/i.test(error.message))
      return 'weather-map-network-failed';
  }
  return 'weather-map-render-failed';
}
