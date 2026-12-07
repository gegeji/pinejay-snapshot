import type { i18n } from 'i18next';
import type { DisplayMessage, LegacyMessage, MessageKey, MessageRef, SupportedLocale } from './messages.js';
import { pluralParameter } from './resources.js';

type TranslationEngine = Pick<i18n, 'exists' | 'language' | 'resolvedLanguage' | 't'>;
export type MissingTranslationReporter = (key: string, locale: string) => void;

export const reportMissingTranslation: MissingTranslationReporter = (key, locale) => {
  console.warn('i18n resource is missing for selected locale', { key, locale });
};

function optionsFor(reference: {
  key: string;
  params: Readonly<Record<string, string | number>>;
}): Record<string, string | number> {
  const parameter = pluralParameter(reference.key);
  const count = parameter ? reference.params[parameter] : undefined;
  return typeof count === 'number' ? { ...reference.params, count } : reference.params;
}

function selectedLocale(engine: TranslationEngine): string {
  return engine.language;
}

function hasSelectedLocaleResource<Key extends MessageKey>(
  engine: TranslationEngine,
  reference: MessageRef<Key>,
  locale = selectedLocale(engine),
): boolean {
  return engine.exists(reference.key, {
    ...optionsFor(reference),
    lng: locale,
    fallbackLng: false,
  } as never);
}

export function renderMessage<Key extends MessageKey>(
  engine: TranslationEngine,
  reference: MessageRef<Key>,
  reportMissing: MissingTranslationReporter = reportMissingTranslation,
  locale?: SupportedLocale | 'zh-HK' | 'ja',
): string {
  const requestedLocale = locale ?? selectedLocale(engine);
  if (!hasSelectedLocaleResource(engine, reference, requestedLocale)) reportMissing(reference.key, requestedLocale);
  return engine.t(reference.key, { ...optionsFor(reference), lng: requestedLocale } as never) as unknown as string;
}

export function renderDisplayMessage(
  engine: TranslationEngine,
  reference: DisplayMessage,
  reportMissing: MissingTranslationReporter = reportMissingTranslation,
): string {
  if ('raw' in reference) return reference.raw;
  return renderMessage(engine, reference, reportMissing);
}

export function renderLegacyMessage(
  engine: TranslationEngine,
  reference: LegacyMessage,
  reportMissing: MissingTranslationReporter,
): string {
  const locale = selectedLocale(engine);
  const options = optionsFor(reference);
  if (!engine.exists(reference.key, { ...options, lng: locale, fallbackLng: false } as never))
    reportMissing(reference.key, locale);
  if (!engine.exists(reference.key, options as never)) {
    return reference.fallback;
  }
  return engine.t(reference.key as never, options as never) as unknown as string;
}
