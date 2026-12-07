import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { parseRuntimeTimestamp } from '../../lib/format';
import { labelValue } from './displayLabels';

type Render = (reference: MessageRef) => string;

export const text = (value: unknown): string => (value == null ? '' : String(value));

export const SOURCE_FLAGS = ['self', 'hearsay', 'archival', 'ai_generated'] as const;
export type SourceFlag = (typeof SOURCE_FLAGS)[number];

export function sourceFlagLabel(m: Render, flag: SourceFlag | 'unmarked'): string {
  return m(message(`chronicleFragments.source.${flag}` as const, {}));
}

export function parseSourceFlags(value: unknown): SourceFlag[] {
  const names = new Set(
    text(value)
      .split(',')
      .map((name) => name.trim()),
  );
  return SOURCE_FLAGS.filter((flag) => names.has(flag));
}

export type ProcessedState = 'pending' | 'extracted' | 'linked';

export function processedState(value: unknown): ProcessedState {
  const n = Number(value);
  return n >= 2 ? 'linked' : n === 1 ? 'extracted' : 'pending';
}

export function processedLabel(m: Render, state: ProcessedState): string {
  return m(message(`chronicleFragments.processed.${state}` as const, {}));
}

export type FragmentBadge =
  | { kind: 'processed'; state: ProcessedState }
  | { kind: 'source'; flag: SourceFlag | 'unmarked' }
  | { kind: 'other'; label: string };

const BADGE_STATES: Record<string, FragmentBadge> = {
  已深度关联: { kind: 'processed', state: 'linked' },
  已提取: { kind: 'processed', state: 'extracted' },
  未处理: { kind: 'processed', state: 'pending' },
  本人记录: { kind: 'source', flag: 'self' },
  转述: { kind: 'source', flag: 'hearsay' },
  档案材料: { kind: 'source', flag: 'archival' },
  'Agent 总结': { kind: 'source', flag: 'ai_generated' },
  来源未标注: { kind: 'source', flag: 'unmarked' },
};

export function readFragmentBadge(label: string): FragmentBadge {
  return BADGE_STATES[label] ?? { kind: 'other', label };
}

export function fragmentBadgeLabel(m: Render, badge: FragmentBadge): string {
  if (badge.kind === 'processed') return processedLabel(m, badge.state);
  if (badge.kind === 'source') return sourceFlagLabel(m, badge.flag);
  return badge.label;
}

export function conversationDay(value: unknown): string {
  return text(value).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? '';
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export function dayGroupLabel(m: Render, day: string): string {
  if (!day) return m(message('chronicleFragments.undatedGroup', {}));
  const parsed = new Date(`${day}T00:00:00Z`);
  const weekday = m(message(`chronicleTimeline.weekday.${WEEKDAYS[parsed.getUTCDay()]}` as const, {}));
  return m(message('chronicleFragments.dayGroup', { date: day, weekday }));
}

const pad = (n: number) => String(n).padStart(2, '0');

function timestampParts(value: unknown): { date: string; clock: string } | null {
  const parsed = parseRuntimeTimestamp(text(value) || null);
  if (!parsed) return null;
  return {
    date: `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`,
    clock: `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`,
  };
}

export function formatDateTime(value: unknown): string {
  const parts = timestampParts(value);
  return parts ? `${parts.date} ${parts.clock}` : text(value);
}

export function formatShortDateTime(value: unknown): string {
  const parts = timestampParts(value);
  return parts ? `${parts.date.slice(5)} ${parts.clock}` : text(value);
}

export function formatDate(value: unknown): string {
  return timestampParts(value)?.date ?? text(value);
}

export function formatMonthDay(value: unknown): string {
  return timestampParts(value)?.date.slice(5) ?? text(value);
}

export function formatClock(value: unknown): string {
  return timestampParts(value)?.clock ?? text(value);
}

const FAMILIES = [
  'feeling',
  'preference',
  'intention',
  'status',
  'impression',
  'assessment',
  'interpretation',
] as const;

export function observationFamilyLabel(m: Render, family: string): string {
  const known = FAMILIES.find((entry) => entry === family);
  return known ? m(message(`chronicleFragments.family.${known}` as const, {})) : labelValue(family);
}
