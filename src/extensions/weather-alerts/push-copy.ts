import i18next from 'i18next';
import { message } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';
import type { WeatherMapLocale } from '../../shared/i18n/weather-map-copy.js';
import { weatherPanelCopyResources } from '../../shared/i18n/weather-panel-copy.js';
import { weatherPushCopyResources } from '../../shared/i18n/weather-push-copy.js';
import type { AirLevel } from '../../shared/contracts/shared/weather-outlook.js';

const engine = i18next.createInstance();
const locales = ['zh-CN', 'en', 'zh-HK', 'ja'] as const;
void engine.init({
  resources: Object.fromEntries(
    locales.map((locale) => [
      locale,
      {
        translation: {
          ...weatherPanelCopyResources[locale].translation,
          ...weatherPushCopyResources[locale].translation,
        },
      },
    ]),
  ),
  lng: 'zh-CN',
  fallbackLng: false,
  initAsync: false,
  interpolation: { escapeValue: false },
});

type PushRef = Parameters<typeof renderMessage>[1];

export function pushText(ref: PushRef, locale: WeatherMapLocale = 'zh-CN'): string {
  return renderMessage(engine, ref, undefined, locale);
}

export function airLevelText(level: AirLevel, locale: WeatherMapLocale = 'zh-CN'): string {
  return pushText(message(`weatherPanel.air.level.${level}`, {}), locale);
}

export function chanceClause(chance: number | null, locale: WeatherMapLocale = 'zh-CN'): string {
  return chance === null ? '' : pushText(message('weatherPush.chance', { chance: String(Math.round(chance)) }), locale);
}

export function mmText(mm: number): string {
  return mm >= 1 ? String(Math.round(mm)) : String(Math.max(0.1, Math.round(mm * 10) / 10));
}
