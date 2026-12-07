import i18next from 'i18next';
import { message as typedMessageRef } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';
import {
  weatherMapDefinitions,
  weatherMapResources,
  type WeatherMapLocale,
} from '../../shared/i18n/weather-map-copy.js';
const engine = i18next.createInstance();
void engine.init({
  resources: weatherMapResources,
  lng: 'zh-CN',
  fallbackLng: false,
  initAsync: false,
  interpolation: { escapeValue: false },
});
export function weatherMapCopy(locale: WeatherMapLocale = 'zh-CN', place = '') {
  const copy = structuredClone(weatherMapResources[locale].translation.weatherMap);
  type StaticKey = Exclude<keyof typeof weatherMapDefinitions, 'weatherMap.nearby' | 'weatherMap.warningBadge'>;
  const text = (key: StaticKey) => renderMessage(engine, typedMessageRef(key, {}), undefined, locale);
  for (const key of Object.keys(copy) as Array<keyof typeof copy>) {
    if (key === 'nearby' || key === 'warningBadge') continue;
    if (typeof copy[key] === 'string')
      (copy as Record<string, unknown>)[key] = text(('weatherMap.' + key) as StaticKey);
    else
      for (const leaf of Object.keys(copy[key]))
        (copy[key] as Record<string, string>)[leaf] = text(('weatherMap.' + key + '.' + leaf) as StaticKey);
  }
  copy.nearby = renderMessage(engine, typedMessageRef('weatherMap.nearby', { place }), undefined, locale);
  return copy;
}
export function weatherWarningBadge(type: string, locale: WeatherMapLocale) {
  return renderMessage(engine, typedMessageRef('weatherMap.warningBadge', { type }), undefined, locale);
}
