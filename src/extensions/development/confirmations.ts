import { dueConditions } from './condition-reminders.js';
import type { WorkStore } from './store.js';
import type { WorkItem } from './types.js';

export interface PendingConfirmation {
  itemId: string;
  itemTitle: string;
  conditionId: string;
  label: string | null;
  text: string;
  since: string;
  running: boolean;
}

export async function readConfirmations(
  store: Pick<WorkStore, 'listAsync' | 'getAsync'>,
  deployed: (item: WorkItem) => Promise<boolean>,
  now: number = Date.now(),
): Promise<PendingConfirmation[]> {
  const items = await store.listAsync({ status: 'follow-up' });
  const live = new Map<string, Promise<boolean>>();
  const isLive = (item: WorkItem): Promise<boolean> => {
    const revision = item.integratedRevision ?? item.verificationRevision ?? '';
    let value = live.get(revision);
    if (value === undefined) {
      value = deployed(item);
      live.set(revision, value);
    }
    return value;
  };
  const rows: PendingConfirmation[] = [];
  const started = new Map<string, string>();
  for (const { item, condition } of dueConditions(items ?? [], now)) {
    if (!(await isLive(item))) continue;
    if (!started.has(item.id)) {
      let since = item.updatedAt;
      try {
        const history = (await store.getAsync(item.id)).history ?? [];
        since = [...history].reverse().find((row) => row.to === 'follow-up')?.at ?? since;
      } catch {}
      started.set(item.id, since);
    }
    rows.push({
      itemId: item.id,
      itemTitle: item.title,
      conditionId: condition.id,
      label: condition.label?.trim() || null,
      text: condition.text ?? '',
      since: started.get(item.id)!,
      running: true,
    });
  }
  return rows.sort((a, b) => a.since.localeCompare(b.since));
}
