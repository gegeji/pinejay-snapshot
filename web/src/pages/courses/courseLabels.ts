import { message as productMessage } from '../../../../src/shared/i18n/messages';
import type { SupportedLocale } from '../../../../src/shared/i18n/messages';
import type { useMessage } from '../../i18n';
import type { LearnedSectionSummary } from '../../hooks/useCourses';
import { formatShortDate } from '../../lib/format';

export type Translate = ReturnType<typeof useMessage>;

export function sectionName(
  m: Translate,
  locale: SupportedLocale,
  section: LearnedSectionSummary,
  n: number = section.ordinal,
): string {
  const detour = section.lane > 0;
  if (detour && section.branchLabel) return section.branchLabel;
  if (!detour && section.pathEntryLabel) return section.pathEntryLabel;
  const base = detour
    ? m(productMessage('courses.ui.detourNumbered', { n }))
    : m(productMessage('courses.detail.metaOrdinal', { n }));
  const date = formatShortDate(section.createdAt, locale);
  return date === '—' ? base : `${base} ${date}`;
}

export function sectionNumbers(sections: readonly LearnedSectionSummary[]): Map<string, number> {
  const ordered = [...sections].sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
  return new Map(ordered.map((section, index) => [section.id, index + 1]));
}

export function currentSectionOf(sections: readonly LearnedSectionSummary[]): LearnedSectionSummary | null {
  return sections.reduce<LearnedSectionSummary | null>(
    (best, section) => (!best || section.ordinal > best.ordinal ? section : best),
    null,
  );
}
