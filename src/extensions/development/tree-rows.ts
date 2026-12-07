import { isClosedStatus } from './tree.js';
import type { ItemKind, ItemStatus } from './types.js';

export interface TreeEntry {
  id: string;
  parent?: string;
  status: ItemStatus;
  kind: ItemKind;
  priority: number;
  createdAt: string;
  dependencies?: string[];
}

export type ClosedMode = 'fold' | 'list' | 'hide';

interface RowPlace {
  key: string;
  depth: number;
  rails: boolean[];
  last: boolean;
}

export type TreeRow<T extends TreeEntry> =
  | (RowPlace & { type: 'item'; entry: T; context: boolean; hasChildren: boolean; open: boolean })
  | (RowPlace & { type: 'closed'; parent: string; count: number; open: boolean });

export interface TreeOptions<T extends TreeEntry> {
  closed: ClosedMode;
  isOpen?: (key: string, depth: number) => boolean;
  include?: (entry: T) => boolean;
}

export const closedKey = (parent: string) => `closed:${parent}`;

const precedes = (a: TreeEntry, b: TreeEntry) =>
  b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

export function siblingOrder<T extends TreeEntry>(siblings: readonly T[]): T[] {
  const ids = new Set(siblings.map((entry) => entry.id));
  const waiting = new Map(
    siblings.map((entry) => [entry.id, (entry.dependencies ?? []).filter((id) => ids.has(id)).length]),
  );
  const ordered: T[] = [];
  let remaining = [...siblings];
  while (remaining.length) {
    const free = remaining.filter((entry) => waiting.get(entry.id) === 0).sort(precedes);
    const next = free[0] ?? [...remaining].sort(precedes)[0];
    ordered.push(next);
    remaining = remaining.filter((entry) => entry.id !== next.id);
    for (const entry of remaining)
      if (entry.dependencies?.includes(next.id)) waiting.set(entry.id, waiting.get(entry.id)! - 1);
  }
  return ordered;
}

export class ItemForest<T extends TreeEntry> {
  readonly byId: Map<string, T>;
  private readonly children = new Map<string, T[]>();

  constructor(readonly entries: readonly T[]) {
    this.byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of entries) {
      if (entry.parent === undefined || !this.byId.has(entry.parent)) continue;
      const list = this.children.get(entry.parent);
      if (list) list.push(entry);
      else this.children.set(entry.parent, [entry]);
    }
  }

  childrenOf(id: string): T[] {
    return this.children.get(id) ?? [];
  }

  rootOf(entry: T): T {
    let current = entry;
    const seen = new Set([entry.id]);
    while (current.parent !== undefined && !seen.has(current.parent)) {
      const up = this.byId.get(current.parent);
      if (!up) break;
      seen.add(up.id);
      current = up;
    }
    return current;
  }

  descendantsOf(id: string): T[] {
    const found: T[] = [];
    const seen = new Set([id]);
    const visit = (parent: string) => {
      for (const child of this.childrenOf(parent)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        found.push(child);
        visit(child.id);
      }
    };
    visit(id);
    return found;
  }

  forestRows(roots: readonly T[], options: TreeOptions<T>): TreeRow<T>[] {
    const walk = this.walker(options);
    const rows: TreeRow<T>[] = [];
    for (const root of roots) rows.push(...walk.root(root));
    return rows;
  }

  subtreeRows(parent: string, options: TreeOptions<T>): TreeRow<T>[] {
    return this.walker(options).level(this.childrenOf(parent), parent, 1, []);
  }

  groupRows(tops: readonly T[], key: string, options: TreeOptions<T>): TreeRow<T>[] {
    return this.walker(options).level(tops, key, 1, []);
  }

  private walker(options: TreeOptions<T>) {
    const include = options.include ?? (() => true);
    const isOpen = options.isOpen ?? ((key: string) => !key.startsWith('closed:'));
    const visible = new Map<string, boolean>();
    const openBelow = new Map<string, boolean>();
    const seen = new Set<string>();
    const scan = (entry: T): void => {
      if (seen.has(entry.id)) return;
      seen.add(entry.id);
      let shown = include(entry);
      let open = false;
      for (const child of this.childrenOf(entry.id)) {
        scan(child);
        shown ||= visible.get(child.id) === true;
        open ||= (visible.get(child.id) === true && !isClosedStatus(child.status)) || openBelow.get(child.id) === true;
      }
      visible.set(entry.id, shown);
      openBelow.set(entry.id, open);
    };
    for (const entry of this.entries) scan(entry);

    const split = (candidates: readonly T[]) => {
      const shown = candidates.filter((entry) => visible.get(entry.id));
      if (options.closed === 'list') return { listed: siblingOrder(shown), folded: [] as T[] };
      const keeps = (entry: T) => !isClosedStatus(entry.status) || openBelow.get(entry.id) === true;
      return {
        listed: siblingOrder(shown.filter(keeps)),
        folded: options.closed === 'fold' ? siblingOrder(shown.filter((entry) => !keeps(entry))) : [],
      };
    };

    const itemRow = (entry: T, depth: number, rails: boolean[], last: boolean): TreeRow<T>[] => {
      const { listed, folded } = split(this.childrenOf(entry.id));
      const hasChildren = listed.length + folded.length > 0;
      const open = hasChildren && isOpen(entry.id, depth);
      const context = !include(entry) || (options.closed !== 'list' && isClosedStatus(entry.status));
      const row: TreeRow<T> = { type: 'item', key: entry.id, entry, context, depth, rails, last, hasChildren, open };
      if (!open) return [row];
      const below = depth === 0 ? [] : [...rails, !last];
      return [row, ...emit(listed, folded, entry.id, depth + 1, below)];
    };

    const emit = (listed: T[], folded: T[], parent: string, depth: number, rails: boolean[]): TreeRow<T>[] => {
      const rows: TreeRow<T>[] = [];
      listed.forEach((entry, at) =>
        rows.push(...itemRow(entry, depth, rails, at === listed.length - 1 && !folded.length)),
      );
      if (!folded.length) return rows;
      const key = closedKey(parent);
      const open = isOpen(key, depth);
      rows.push({ type: 'closed', key, parent, count: folded.length, depth, rails, last: !open, open });
      if (open) folded.forEach((entry, at) => rows.push(...itemRow(entry, depth, rails, at === folded.length - 1)));
      return rows;
    };

    return {
      root: (entry: T) => (visible.get(entry.id) ? itemRow(entry, 0, [], true) : []),
      level: (candidates: readonly T[], parent: string, depth: number, rails: boolean[]) => {
        const { listed, folded } = split(candidates);
        return emit(listed, folded, parent, depth, rails);
      },
    };
  }
}
