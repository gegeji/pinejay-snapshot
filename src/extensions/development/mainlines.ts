import { isDue, isTerminal, openConditions, partiallyImplemented } from './conditions.js';
import type { WorkStore } from './store.js';
import type {
  ItemStatus,
  MainlineEntry,
  MainlineMember,
  MainlineProgress,
  MainlineView,
  NewWorkItem,
  WorkExecution,
  WorkItem,
} from './types.js';
import { siblingOrder } from './tree-rows.js';

const ACTIVE: ItemStatus[] = ['awaiting-verification', 'awaiting-integration', 'follow-up'];
const CLOSED: ItemStatus[] = ['done', 'withdrawn', 'absorbed'];

export type ConfirmationWait = 'production' | 'user' | 'not-due';
export function confirmationWaits(item: Pick<WorkItem, 'status' | 'acceptance'>, now = Date.now()): ConfirmationWait[] {
  if (item.status !== 'follow-up') return [];
  const waits = new Set<ConfirmationWait>();
  for (const condition of [...openConditions(item, 'production'), ...openConditions(item, 'user')])
    waits.add(isDue(condition, now) ? (condition.check as 'production' | 'user') : 'not-due');
  return [...waits];
}

export function mainlineRanks(items: WorkItem[]): Map<string, number> {
  return new Map(
    items
      .filter((item) => item.kind === 'mainline' && item.rank !== undefined && !CLOSED.includes(item.status))
      .map((item) => [item.id, item.rank!]),
  );
}

export function byMainlineRank<T extends Pick<WorkItem, 'mainline'>>(list: T[], ranks: Map<string, number>): T[] {
  const rankOf = (item: T) => (item.mainline ? ranks.get(item.mainline) : undefined) ?? Number.POSITIVE_INFINITY;
  return [...list].sort((a, b) => rankOf(a) - rankOf(b));
}

function progressOf(mainline: WorkItem, members: WorkItem[], started: ReadonlySet<string>): MainlineProgress {
  if (mainline.status === 'done') return 'closed';
  if (mainline.status === 'withdrawn') return 'withdrawn';
  const tracked = members.filter((item) => item.status !== 'withdrawn' && item.status !== 'absorbed');
  if (!tracked.length) return 'empty';
  const live = tracked.filter((item) => item.status !== 'proposed' && item.status !== 'deferred');
  if (!live.length) return 'pending';
  if (live.every((item) => item.status === 'done')) return 'completed';
  const unfinished = live.filter((item) => item.status !== 'done');
  if (unfinished.every((item) => item.pause)) return 'paused';
  if (live.some((item) => ACTIVE.includes(item.status) || item.status === 'done' || started.has(item.id)))
    return 'in-progress';
  return 'pending';
}

export function startedItems(executions: Map<string, WorkExecution[]>): Set<string> {
  const started = new Set<string>();
  for (const [id, own] of executions)
    if (own.some((e) => e.status === 'running') || partiallyImplemented(own)) started.add(id);
  return started;
}

export function buildMainlineView(
  items: WorkItem[],
  actionable: Map<string, WorkExecution['role']>,
  options: { all?: boolean; started?: ReadonlySet<string> } = {},
): MainlineView {
  const mainlines = items
    .filter((item) => item.kind === 'mainline' && (options.all || !CLOSED.includes(item.status)))
    .sort(
      (a, b) =>
        Number(CLOSED.includes(a.status)) - Number(CLOSED.includes(b.status)) ||
        (a.rank ?? Number.POSITIVE_INFINITY) - (b.rank ?? Number.POSITIVE_INFINITY) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );
  const entries = mainlines.map((mainline): MainlineEntry => {
    const members = siblingOrder(items.filter((item) => item.mainline === mainline.id));
    const view = members.map((item): MainlineMember => ({
      id: item.id,
      title: item.title,
      kind: item.kind,
      status: item.status,
      priority: item.priority,
      dependencies: item.dependencies,
      next: actionable.get(item.id) ?? null,
      verdict: item.review?.verdict ?? null,
    }));
    const counts: Partial<Record<ItemStatus, number>> = {};
    for (const item of members) counts[item.status] = (counts[item.status] ?? 0) + 1;
    const confirmation = { production: 0, user: 0, notDue: 0 };
    for (const item of members)
      for (const wait of confirmationWaits(item)) confirmation[wait === 'not-due' ? 'notDue' : wait] += 1;
    return {
      id: mainline.id,
      title: mainline.title,
      rank: mainline.rank ?? null,
      status: mainline.status,
      progress: progressOf(mainline, members, options.started ?? new Set()),
      authorizedBy: mainline.authorizedBy,
      rankAuthorizedBy: mainline.rankAuthorizedBy ?? null,
      counts,
      confirmation,
      paused: members.filter((item) => item.pause && !isTerminal(item.status)).length,
      members: view,
      next: CLOSED.includes(mainline.status) ? null : (view.find((member) => member.next) ?? null),
    };
  });
  return {
    mainlines: entries,
    unassignedOpen: items.filter((item) => item.kind !== 'mainline' && !item.mainline && !CLOSED.includes(item.status))
      .length,
  };
}

function confirmationLine(entry: MainlineEntry): string[] {
  const waits = entry.confirmation as MainlineEntry['confirmation'] | undefined;
  if (!waits || !(waits.production + waits.user + waits.notDue)) return [];
  return [`  live, follow-up: production check ${waits.production}, user ${waits.user}, not yet due ${waits.notDue}`];
}

export function formatMainlineView(view: MainlineView): string {
  const lines: string[] = [];
  for (const entry of view.mainlines) {
    const counts = Object.entries(entry.counts)
      .map(([status, count]) => `${status} ${count}`)
      .join(', ');
    lines.push(
      `${entry.rank === null ? 'Unranked' : `Mainline ${entry.rank}`} · ${entry.id} ${entry.title}`,
      `  progress: ${entry.progress}${counts ? ` (${counts})` : ''}`,
      ...confirmationLine(entry),
      ...(entry.paused ? [`  paused: ${entry.paused}`] : []),
      `  next: ${entry.next ? `${entry.next.id} [${entry.next.next}] ${entry.next.title}` : 'none'}`,
    );
    for (const member of entry.members)
      lines.push(
        `  - ${member.id} [${member.status}]${member.verdict ? ` review ${member.verdict}` : ''}${member.next ? ` can start ${member.next}` : ''} ${member.title}`,
      );
    lines.push('');
  }
  if (!view.mainlines.length) lines.push('No mainlines registered.', '');
  lines.push(`Open items outside any mainline: ${view.unassignedOpen}`);
  return lines.join('\n');
}

export interface MainlinePlanEntry {
  id: string;
  rank: number;
  authorizedBy: string;
  reason: string;
  members: string[];
  create?: Pick<NewWorkItem, 'title' | 'module' | 'purpose' | 'impact' | 'description' | 'acceptance'> &
    Partial<Pick<NewWorkItem, 'sources'>>;
}
export interface MainlinePlan {
  mainlines: MainlinePlanEntry[];
}
export type MainlinePlanAction =
  | { action: 'create'; id: string; rank: number }
  | { action: 'declare'; id: string; from: ItemStatus }
  | { action: 'rank'; id: string; from: number | null; to: number }
  | { action: 'assign'; id: string; mainline: string; from: string | null };

function validatePlan(plan: unknown): MainlinePlan {
  const value = plan as MainlinePlan;
  if (!value || !Array.isArray(value.mainlines) || !value.mainlines.length)
    throw new Error('Plan needs a nonempty mainlines array');
  for (const entry of value.mainlines) {
    for (const field of ['id', 'authorizedBy', 'reason'] as const)
      if (typeof entry[field] !== 'string' || !entry[field].trim()) throw new Error(`Plan entry needs ${field}`);
    if (!Number.isInteger(entry.rank)) throw new Error(`Plan entry ${entry.id} needs an integer rank`);
    if (!Array.isArray(entry.members) || entry.members.some((m) => typeof m !== 'string' || !m.trim()))
      throw new Error(`Plan entry ${entry.id} needs a members array of item IDs`);
  }
  return value;
}

export function applyMainlinePlan(
  store: Pick<WorkStore, 'get' | 'create' | 'declareMainline' | 'rankMainline' | 'assignMainline'>,
  planInput: unknown,
  options: { dryRun?: boolean } = {},
): MainlinePlanAction[] {
  const plan = validatePlan(planInput);
  const actions: MainlinePlanAction[] = [];
  const find = (id: string) => {
    try {
      return store.get(id).item;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Unknown work item')) return null;
      throw error;
    }
  };
  for (const entry of plan.mainlines) {
    const existing = find(entry.id);
    if (!existing) {
      if (!entry.create) throw new Error(`${entry.id} does not exist and the plan gives no fields to create it`);
      actions.push({ action: 'create', id: entry.id, rank: entry.rank });
      if (!options.dryRun)
        store.create({
          ...entry.create,
          id: entry.id,
          kind: 'mainline',
          rank: entry.rank,
          authorizedBy: entry.authorizedBy,
        });
    } else {
      if (existing.kind !== 'mainline') {
        actions.push({ action: 'declare', id: entry.id, from: existing.status });
        if (!options.dryRun) store.declareMainline(entry.id, entry.authorizedBy, entry.reason);
      }
      if (existing.rank !== entry.rank) {
        actions.push({ action: 'rank', id: entry.id, from: existing.rank ?? null, to: entry.rank });
        if (!options.dryRun) store.rankMainline(entry.id, entry.rank, entry.authorizedBy, entry.reason);
      }
    }
    for (const member of entry.members) {
      const item = find(member);
      if (!item) throw new Error(`Unknown work item: ${member}`);
      if (item.mainline === entry.id) continue;
      actions.push({ action: 'assign', id: member, mainline: entry.id, from: item.mainline ?? null });
      if (!options.dryRun) store.assignMainline(member, entry.id, entry.reason);
    }
  }
  return actions;
}
