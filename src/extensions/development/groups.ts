import { itemStage } from './agent-views.js';
import { buildMainlineView, confirmationWaits, type ConfirmationWait } from './mainlines.js';
import type { PlannedStage } from './stages.js';
import { ItemForest, siblingOrder } from './tree-rows.js';
import type {
  ItemKind,
  ItemStatus,
  MainlineProgress,
  PauseKind,
  ReviewVerdict,
  WorkExecution,
  WorkItem,
} from './types.js';

export interface GroupRow {
  id: string;
  title: string;
  kind: ItemKind;
  status: ItemStatus;
  stage: PlannedStage;
  module: string;
  impact: string;
  moduleKey: string | null;
  affectsSystem: boolean;
  verdict: ReviewVerdict | null;
  duplicateOf: string | null;
  candidate: boolean;
  pause: PauseKind | null;
  waits: ConfirmationWait[];
  createdAt: string;
  ageDays: number;
}

export interface MainlineGroup {
  kind: 'mainline';
  id: string;
  title: string;
  rank: number | null;
  progress: MainlineProgress;
  next: { id: string; title: string; role: WorkExecution['role'] } | null;
  rows: GroupRow[];
}

export interface ModuleGroup {
  kind: 'module';
  moduleKey: string | null;
  oldestDays: number;
  roots: string[];
  rows: GroupRow[];
}

export interface GroupedView {
  mainlines: MainlineGroup[];
  modules: ModuleGroup[];
  total: number;
}

export const OLD_DAYS = 30;
const CLOSED: ItemStatus[] = ['done', 'withdrawn', 'absorbed'];
const DAY = 24 * 60 * 60 * 1000;
const byAge = (a: GroupRow, b: GroupRow) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

function row(item: WorkItem, now: number): GroupRow {
  const verdict = item.review?.verdict ?? null;
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    status: item.status,
    stage: itemStage(item),
    module: item.module,
    impact: item.impact,
    moduleKey: item.moduleKey ?? null,
    affectsSystem: item.scope === 'system' && verdict === 'current',
    verdict,
    duplicateOf: item.review?.duplicateOf ?? null,
    candidate: verdict === 'stale' || verdict === 'duplicate-candidate',
    pause: item.pause?.kind ?? null,
    waits: confirmationWaits(item, now),
    createdAt: item.createdAt,
    ageDays: Math.max(0, Math.floor((now - Date.parse(item.createdAt)) / DAY)),
  };
}

export function buildGroupedView(
  items: WorkItem[],
  actionable: Map<string, WorkExecution['role']>,
  now: number = Date.now(),
  started: ReadonlySet<string> = new Set(),
): GroupedView {
  const open = items.filter((item) => item.kind !== 'mainline' && !CLOSED.includes(item.status));
  const rows = new Map(open.map((item) => [item.id, row(item, now)]));
  const forest = new ItemForest(items);
  const placed = new Set<string>();

  const mainlines: MainlineGroup[] = [];
  for (const entry of buildMainlineView(items, actionable, { started }).mainlines) {
    const members = entry.members.map((member) => rows.get(member.id)).filter((member) => member !== undefined);
    if (!members.length) continue;
    for (const member of members) placed.add(member.id);
    mainlines.push({
      kind: 'mainline',
      id: entry.id,
      title: entry.title,
      rank: entry.rank,
      progress: entry.progress,
      next: entry.next?.next ? { id: entry.next.id, title: entry.next.title, role: entry.next.next } : null,
      rows: members,
    });
  }

  const loose = [...rows.values()].filter((entry) => !placed.has(entry.id));
  const byModule = new Map<string | null, { rows: GroupRow[]; roots: Map<string, WorkItem> }>();
  for (const entry of loose) {
    const root = forest.rootOf(forest.byId.get(entry.id)!);
    const key = root.moduleKey ?? null;
    const group = byModule.get(key) ?? { rows: [] as GroupRow[], roots: new Map<string, WorkItem>() };
    group.rows.push(entry);
    group.roots.set(root.id, root);
    byModule.set(key, group);
  }
  const modules: ModuleGroup[] = [...byModule.entries()]
    .map(([moduleKey, group]): ModuleGroup => ({
      kind: 'module',
      moduleKey,
      oldestDays: Math.max(...group.rows.map((entry) => entry.ageDays)),
      roots: siblingOrder([...group.roots.values()]).map((root) => root.id),
      rows: [...group.rows].sort(byAge),
    }))
    .sort(
      (a, b) =>
        Number(a.moduleKey === null) - Number(b.moduleKey === null) ||
        b.rows.length - a.rows.length ||
        (a.moduleKey ?? '').localeCompare(b.moduleKey ?? ''),
    );

  return { mainlines, modules, total: open.length };
}
