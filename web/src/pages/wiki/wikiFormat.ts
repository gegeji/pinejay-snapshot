import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { formatClockTime, parseRuntimeTimestamp } from '../../lib/format';

export const WIKI_ROOT = '/m/wiki';

export function wikiPagePath(pageId: string): string {
  return `${WIKI_ROOT}?page=${encodeURIComponent(pageId)}`;
}

export function wikiNetworkPath(pageId: string): string {
  return `${WIKI_ROOT}?focus=${encodeURIComponent(pageId)}`;
}

export function wikiSourcePath(docId: string, paragraph: number | null, fromPageId: string | null): string {
  const params = new URLSearchParams({ doc: docId });
  if (paragraph !== null) params.set('p', String(paragraph));
  if (fromPageId) params.set('from', fromPageId);
  return `${WIKI_ROOT}?${params.toString()}`;
}

export const WIKI_LODY_PATH = `${WIKI_ROOT}?view=lody`;

export function wikiSnapshotPath(snapshotId: string, fromPageId: string | null): string {
  const params = new URLSearchParams({ snapshot: snapshotId });
  if (fromPageId) params.set('from', fromPageId);
  return `${WIKI_ROOT}?${params.toString()}`;
}

export function wikiDate(value: string, m: (reference: MessageRef) => string): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) return m(message('wiki.date', { month: Number(day[2]), day: Number(day[3]) }));
  const date = parseRuntimeTimestamp(value);
  if (!date) return value;
  return m(message('wiki.date', { month: date.getMonth() + 1, day: date.getDate() }));
}

export function wikiDateTime(value: string, m: (reference: MessageRef) => string): string {
  return m(message('wiki.dateTime', { date: wikiDate(value, m), time: formatClockTime(value) }));
}
