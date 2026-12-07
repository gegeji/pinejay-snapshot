import i18next from 'i18next';
import { useCallback } from 'react';
import { initReactI18next, useTranslation } from 'react-i18next';
import {
  defaultLocale,
  isSupportedLocale,
  legacyMessage,
  supportedLocales,
  type MessageRef,
  type SupportedLocale,
} from '../../src/shared/i18n/messages';
import { renderLegacyMessage, renderMessage, type MissingTranslationReporter } from '../../src/shared/i18n/render';
import { translationResources, zhCN } from '../../src/shared/i18n/resources';

export const localeStorageKey = 'nanoclaw-locale';

export function initialLocale(storage: Pick<Storage, 'getItem'> | null): SupportedLocale {
  const saved = storage?.getItem(localeStorageKey);
  return isSupportedLocale(saved) ? saved : defaultLocale;
}

export function saveLocale(storage: Pick<Storage, 'setItem'>, locale: SupportedLocale): void {
  storage.setItem(localeStorageKey, locale);
}

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export const webI18n = i18next.createInstance();

function syncDocumentLanguage(locale: string): void {
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
}

webI18n.on('languageChanged', syncDocumentLanguage);

void webI18n.use(initReactI18next).init({
  resources: translationResources,
  lng: initialLocale(browserStorage()),
  fallbackLng: defaultLocale,
  supportedLngs: supportedLocales,
  defaultNS: 'translation',
  interpolation: { escapeValue: false },
  returnNull: false,
});

export type WebTranslationResource = typeof zhCN;

export async function changeLocale(
  locale: SupportedLocale,
  storage: Pick<Storage, 'setItem'> | null = browserStorage(),
): Promise<void> {
  await webI18n.changeLanguage(locale);
  try {
    if (storage) saveLocale(storage, locale);
  } catch {}
}

export function useLocale(): SupportedLocale {
  const { i18n } = useTranslation();
  return isSupportedLocale(i18n.language) ? i18n.language : defaultLocale;
}

export const i18nMissingTranslationEvent = 'nanoclaw:i18n-missing-translation';

export const reportWebMissingTranslation: MissingTranslationReporter = (key, locale) => {
  window.dispatchEvent(new CustomEvent(i18nMissingTranslationEvent, { detail: { key, locale } }));
};

export function renderDefaultMessage(reference: MessageRef): string {
  return renderMessage(webI18n, reference, reportWebMissingTranslation, defaultLocale);
}

export function useMessage(): (reference: MessageRef) => string {
  const { i18n } = useTranslation();
  return useCallback(
    (reference: MessageRef) => renderMessage(i18n, reference, reportWebMissingTranslation),
    [i18n, i18n.language],
  );
}

export function useLegacyMessage(): (reference: MessageRef | undefined, fallback: string) => string {
  const { i18n } = useTranslation();
  return useCallback(
    (reference: MessageRef | undefined, fallback: string) =>
      reference
        ? renderLegacyMessage(
            i18n,
            legacyMessage(reference.key, fallback, reference.params),
            reportWebMissingTranslation,
          )
        : fallback,
    [i18n, i18n.language],
  );
}
