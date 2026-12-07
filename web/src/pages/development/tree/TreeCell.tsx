import { useMemo, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { message } from '../../../../../src/shared/i18n/messages';
import { ItemForest, type TreeRow } from '../../../../../src/extensions/development/tree-rows';
import type { WorkItemListEntry } from '../../../../../src/extensions/development/types';
import { useMessage } from '../../../i18n';
import { cn } from '../../../lib/cn';

export type ItemRow = TreeRow<WorkItemListEntry>;

export const TREE_RULE = 'absolute left-[5px] w-px bg-border-strong';

export function useForest(entries: WorkItemListEntry[]) {
  return useMemo(() => new ItemForest(entries), [entries]);
}

const FOLDS_KEY = 'development.tree.toggled';

const readToggled = (): ReadonlySet<string> => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(FOLDS_KEY) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((key) => typeof key === 'string') : []);
  } catch {
    return new Set();
  }
};

const saveToggled = (keys: ReadonlySet<string>) => {
  try {
    sessionStorage.setItem(FOLDS_KEY, JSON.stringify([...keys]));
  } catch {
    return;
  }
};

export function useFolds() {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(readToggled);
  const isOpen = (key: string, depth: number) => {
    const openByDefault = depth > 0 && !key.startsWith('closed:');
    return toggled.has(key) ? !openByDefault : openByDefault;
  };
  const toggle = (key: string) =>
    setToggled((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveToggled(next);
      return next;
    });
  return { isOpen, toggle };
}

export function TreeCell({
  row,
  onToggle,
  corner,
  children,
  className,
}: {
  row: ItemRow;
  onToggle: (key: string) => void;
  corner?: number;
  children: ReactNode;
  className?: string;
}) {
  const m = useMessage();
  const at = corner === undefined ? '50%' : `${corner}px`;
  const foldable = row.type === 'item' && row.hasChildren;
  return (
    <span
      data-tree-cell={row.key}
      data-tree-depth={row.depth}
      className={cn('flex min-w-0 flex-1 items-stretch self-stretch', className)}
    >
      {row.depth > 0 ? (
        <>
          {row.rails.map((rail, index) => (
            <span key={index} aria-hidden data-tree-rail={rail ? 'line' : 'gap'} className="relative w-[20px] shrink-0">
              {rail ? <span className={cn(TREE_RULE, 'inset-y-0')} /> : null}
            </span>
          ))}
          <span aria-hidden className="relative w-[20px] shrink-0" data-tree-corner={row.last ? 'last' : 'mid'}>
            <span
              className={cn(TREE_RULE, 'top-0', !row.last && 'h-full')}
              style={row.last ? { height: at } : undefined}
            />
            <span className="absolute left-[5px] h-px w-[13px] bg-border-strong" style={{ top: at }} />
          </span>
        </>
      ) : null}
      <span
        className={cn('relative flex w-[12px] shrink-0', corner === undefined ? 'items-center' : 'items-start')}
        style={corner === undefined ? undefined : { paddingTop: corner - 9 }}
      >
        {foldable ? (
          <>
            <button
              type="button"
              aria-expanded={row.open}
              aria-label={m(
                message(row.open ? 'development.tree.collapse' : 'development.tree.expand', { title: row.entry.title }),
              )}
              onClick={() => onToggle(row.key)}
              data-tree-toggle={row.key}
              className="relative z-[1] -m-[4px] flex size-[20px] items-center justify-center rounded-xs text-text-muted outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent"
            >
              <ChevronDown size={10} strokeWidth={2.6} aria-hidden className={cn(!row.open && '-rotate-90')} />
            </button>
            {row.open ? (
              <span
                aria-hidden
                data-tree-stem
                className={cn(TREE_RULE, 'bottom-0')}
                style={{ top: corner === undefined ? 'calc(50% + 8px)' : corner + 9 }}
              />
            ) : null}
          </>
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 items-stretch pl-[8px]">{children}</span>
    </span>
  );
}

export function ClosedToggle({
  row,
  onToggle,
}: {
  row: Extract<ItemRow, { type: 'closed' }>;
  onToggle: (key: string) => void;
}) {
  const m = useMessage();
  return (
    <button
      type="button"
      aria-expanded={row.open}
      onClick={() => onToggle(row.key)}
      data-tree-closed={row.parent}
      className="flex items-center gap-[8px] self-center rounded-xs py-[6px] text-meta text-text-muted outline-none hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-accent"
    >
      <ChevronDown size={10} strokeWidth={2.6} aria-hidden className={cn('ml-px', !row.open && '-rotate-90')} />
      {m(message('development.tree.closedChildren', { count: row.count }))}
    </button>
  );
}
