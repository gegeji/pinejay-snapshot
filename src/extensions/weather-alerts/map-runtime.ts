export interface WeatherMapRuntime {
  amapKey?: string;
  mapboxPublicToken?: string;
  cacheRoot?: string;
}
let runtime: WeatherMapRuntime = {};
export function configureWeatherMapRuntime(value: WeatherMapRuntime): void {
  runtime = { ...value };
}
export function weatherMapRuntime(): Readonly<WeatherMapRuntime> {
  return runtime;
}
