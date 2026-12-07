import type { PlannedStage, StageFlag } from './stages.js';
import type { ItemKind, ItemStatus, WorkItem } from './types.js';

export const MAX_TREE_DEPTH = 3;

const CLOSED: readonly ItemStatus[] = ['done', 'withdrawn', 'absorbed'];
export const isClosedStatus = (status: ItemStatus) => CLOSED.includes(status);

export interface TreeNode {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  parent?: string;
}

export function storedParent(raw: Pick<WorkItem, 'parent'> & { mainline?: string }): string | undefined {
  return raw.parent ?? raw.mainline;
}

export function ancestorsOf(id: string, parentOf: (id: string) => string | undefined): string[] {
  const chain: string[] = [];
  const seen = new Set([id]);
  for (let next = parentOf(id); next !== undefined && !seen.has(next); next = parentOf(next)) {
    chain.push(next);
    seen.add(next);
  }
  return chain;
}

export function depthOf(id: string, parentOf: (id: string) => string | undefined): number {
  return ancestorsOf(id, parentOf).length + 1;
}

export function rootMainline<T extends TreeNode>(item: T, lookup: (id: string) => T | undefined): string | undefined {
  if (item.kind === 'mainline') return undefined;
  const chain = ancestorsOf(item.id, (id) => (id === item.id ? item.parent : lookup(id)?.parent));
  const root = chain.length ? lookup(chain[chain.length - 1]) : undefined;
  return root?.kind === 'mainline' ? root.id : undefined;
}

export function childrenIndex<T extends Pick<TreeNode, 'id' | 'parent'>>(items: Iterable<T>): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const item of items) {
    if (item.parent === undefined) continue;
    const list = index.get(item.parent);
    if (list) list.push(item);
    else index.set(item.parent, [item]);
  }
  return index;
}

export function descendantsOf<T extends Pick<TreeNode, 'id' | 'parent'>>(id: string, index: Map<string, T[]>): T[] {
  const found: T[] = [];
  const seen = new Set([id]);
  const visit = (parent: string) => {
    for (const child of index.get(parent) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      found.push(child);
      visit(child.id);
    }
  };
  visit(id);
  return found;
}

export function subtreeHeight<T extends Pick<TreeNode, 'id' | 'parent'>>(id: string, index: Map<string, T[]>): number {
  const seen = new Set<string>();
  const height = (node: string): number => {
    if (seen.has(node)) return 0;
    seen.add(node);
    return 1 + Math.max(0, ...(index.get(node) ?? []).map((child) => height(child.id)));
  };
  return height(id);
}

export function parentProblem<T extends TreeNode>(
  item: Pick<T, 'id' | 'kind'>,
  target: T,
  items: Iterable<T>,
): string | null {
  if (item.kind === 'mainline') return 'A mainline is the root of its tree and hangs under no other item';
  if (target.id === item.id) return 'An item cannot hang under itself';
  const all = [...items];
  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const index = childrenIndex(all);
  if (descendantsOf(item.id, index).some((entry) => entry.id === target.id))
    return `${target.id} is below ${item.id}; an item cannot hang under its own child`;
  if (isClosedStatus(target.status)) return `${target.id} is ${target.status}; hang the item under an open item`;
  const level = depthOf(target.id, (id) => byId.get(id)?.parent) + subtreeHeight(item.id, index);
  if (level > MAX_TREE_DEPTH)
    return `Under ${target.id} the tree would reach level ${level}; it holds at most ${MAX_TREE_DEPTH} levels (mainline, item, child item). Register it as an item of its own instead`;
  return null;
}

export const CHILD_SEGMENTS = ['done', 'review', 'merged-unverified', 'waiting', 'todo', 'withdrawn'] as const;
export type ChildSegment = (typeof CHILD_SEGMENTS)[number];

export function childSegment(entry: { stage: PlannedStage; flags?: StageFlag[] }): ChildSegment {
  if (entry.stage === 'done') return 'done';
  if (entry.stage === 'withdrawn') return 'withdrawn';
  if (entry.flags?.includes('merged-unverified')) return 'merged-unverified';
  if (entry.stage === 'review') return 'review';
  if (entry.stage === 'triage' || entry.stage === 'mergeable' || entry.stage === 'follow-up') return 'waiting';
  return 'todo';
}

export interface ChildProgress {
  total: number;
  counts: Record<ChildSegment, number>;
}

export function childProgress(entries: Array<{ stage: PlannedStage; flags?: StageFlag[] }>): ChildProgress {
  const counts = Object.fromEntries(CHILD_SEGMENTS.map((segment) => [segment, 0])) as Record<ChildSegment, number>;
  for (const entry of entries) counts[childSegment(entry)] += 1;
  return { total: entries.length, counts };
}
