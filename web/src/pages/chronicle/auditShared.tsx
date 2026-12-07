import { message, type SupportedLocale } from '../../../../src/shared/i18n/messages';
import type { useMessage } from '../../i18n';
import { parseRuntimeTimestamp } from '../../lib/format';
import { labelValue } from './displayLabels';

export type MessageRenderer = ReturnType<typeof useMessage>;

export const text = (value: unknown): string => (value == null ? '' : String(value));

export function formatCount(value: number, locale: SupportedLocale): string {
  return new Intl.NumberFormat(locale).format(value);
}

const ENTITY_TYPES = ['person', 'place', 'organization', 'concept'] as const;

function isOneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

function fallbackLabel(value: unknown): string {
  return labelValue(value) || text(value);
}

export function entityTypeLabel(value: unknown, m: MessageRenderer): string {
  const raw = text(value);
  return isOneOf(ENTITY_TYPES, raw) ? m(message(`chronicleAuditor.entityType.${raw}`, {})) : fallbackLabel(raw);
}

const pad = (value: number) => String(value).padStart(2, '0');

export function clockTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function monthDay(date: Date): string {
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function shortDateTime(value: unknown): string {
  const date = parseRuntimeTimestamp(text(value));
  return date ? `${monthDay(date)} ${clockTime(date)}` : text(value);
}
