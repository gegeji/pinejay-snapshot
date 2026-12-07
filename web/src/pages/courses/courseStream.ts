import type { CourseStreamItem } from '../../hooks/useCourseLive';

export interface OptimisticMessage {
  requestId: string;
  text: string;
  at: string;
  status: 'sending' | 'sent' | 'failed';
  messageId?: string;
  error?: string;
}

function compareItems(a: CourseStreamItem, b: CourseStreamItem): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function mergeStreamItems(
  current: readonly CourseStreamItem[],
  incoming: readonly CourseStreamItem[],
): CourseStreamItem[] {
  if (incoming.length === 0) return current as CourseStreamItem[];
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort(compareItems);
}

export function reconcileOptimistic(
  optimistic: readonly OptimisticMessage[],
  items: readonly CourseStreamItem[],
): OptimisticMessage[] {
  const ids = new Set(items.map((item) => item.id));
  return optimistic.filter((entry) => {
    if (entry.messageId && ids.has(entry.messageId)) return false;
    if (entry.status === 'sent' && !entry.messageId) {
      return !items.some(
        (item) =>
          item.kind === 'learner_message' && item.origin === 'web' && item.text === entry.text && item.at >= entry.at,
      );
    }
    return true;
  });
}

export interface SectionBlock {
  sectionId: string | null;
  items: CourseStreamItem[];
}

export function groupBySection(items: readonly CourseStreamItem[]): SectionBlock[] {
  const blocks: SectionBlock[] = [];
  for (const item of items) {
    const last = blocks.at(-1);
    if (last && last.sectionId === item.sectionId) last.items.push(item);
    else blocks.push({ sectionId: item.sectionId, items: [item] });
  }
  return blocks;
}

export const TUTOR_PENDING_WINDOW_MS = 10 * 60_000;

export function tutorIsWriting(
  items: readonly CourseStreamItem[],
  optimistic: readonly OptimisticMessage[],
  now: number,
): boolean {
  if (optimistic.some((entry) => entry.status !== 'failed')) return true;
  const last = items.at(-1);
  if (!last) return false;
  if (last.kind !== 'learner_message' && last.kind !== 'selection' && last.kind !== 'practice_answer') return false;
  return now - Date.parse(last.at) < TUTOR_PENDING_WINDOW_MS;
}

export interface PendingTurn {
  id: string;
  text: string;
  state?: 'sending' | 'failed';
  requestId?: string;
}

export function pendingTurnsOf(
  items: readonly CourseStreamItem[],
  optimistic: readonly OptimisticMessage[],
): PendingTurn[] {
  const tail: PendingTurn[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === 'learner_message') tail.unshift({ id: item.id, text: item.text });
    else if (item.kind === 'selection' || item.kind === 'practice_answer')
      tail.unshift({ id: item.id, text: item.label });
    else break;
  }
  return [
    ...tail,
    ...optimistic.map((entry) => ({
      id: entry.requestId,
      text: entry.text,
      state: entry.status === 'failed' ? ('failed' as const) : ('sending' as const),
      requestId: entry.requestId,
    })),
  ];
}
