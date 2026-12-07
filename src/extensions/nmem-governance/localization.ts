import i18next from 'i18next';
import { memoryAuditsCopyResources } from '../../shared/i18n/memory-audits-copy.js';
import { productErrorResources } from '../../shared/i18n/product-error-copy.js';
import { message, type MessageKey, type MessageParameters } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';
export type GovernanceLocale = keyof typeof memoryAuditsCopyResources;
export function governanceLocale(value: unknown): GovernanceLocale {
  return typeof value === 'string' && Object.hasOwn(memoryAuditsCopyResources, value)
    ? (value as GovernanceLocale)
    : 'zh-CN';
}
const engine = i18next.createInstance();
void engine.init({
  initAsync: false,
  lng: 'zh-CN',
  fallbackLng: false,
  interpolation: { escapeValue: false },
  resources: Object.fromEntries(
    Object.entries(memoryAuditsCopyResources).map(([locale, resource]) => [
      locale,
      { translation: { ...resource.translation, ...productErrorResources[locale as GovernanceLocale].translation } },
    ]),
  ),
});
export function governanceText<Key extends MessageKey>(
  locale: GovernanceLocale,
  key: Key,
  params: MessageParameters[Key],
): string {
  return renderMessage(engine, message(key, params), undefined, locale);
}
