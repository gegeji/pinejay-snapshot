import type { SupportedLocale } from './messages.js';

export function formatNumber(value: number, locale: SupportedLocale): string {
  return new Intl.NumberFormat(locale).format(value);
}

export function formatDateTime(value: Date, locale: SupportedLocale): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(value);
}

export function pseudoLocalize(value: string): string {
  const expanded = value.replace(/[A-Za-z]/g, (letter) => {
    const replacements: Record<string, string> = {
      a: 'á',
      e: 'ë',
      i: 'ï',
      o: 'ø',
      u: 'ü',
      A: 'Á',
      E: 'Ë',
      I: 'Ï',
      O: 'Ø',
      U: 'Ü',
    };
    return replacements[letter] ?? letter;
  });
  return `［${expanded.replace(/ /g, '  ')}］`;
}
