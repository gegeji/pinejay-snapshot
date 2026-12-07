import { useMemo } from 'react';
import { message } from '../../../../src/shared/i18n/messages';
import { formatNumber } from '../../../../src/shared/i18n/format';
import type { ItemForest } from '../../../../src/extensions/development/tree-rows';
import type { WorkItemListEntry } from '../../../../src/extensions/development/types';
import { isClosedStatus } from '../../../../src/extensions/development/tree';
import { Pill } from '../../components/ui/Pill';
import { ROW_HOVER, STRETCHED_LINK, TextLink } from '../../components/ui/TextLink';
import { useLocale, useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { ChildProgressBar } from './ItemTree';
import { ItemStageDot, KIND_LABELS, StageFlags, detailPath, timeOf, updatedLabel } from './shared';
import { ClosedToggle, TreeCell, type ItemRow } from './tree/TreeCell';

export type ListRow =
  (ItemRow & { groupStart: boolean }) | { type: 'section'; key: string; count: number; groupStart: true };

export function buildListRows(
  tabRows: WorkItemListEntry[],
  forest: ItemForest<WorkItemListEntry>,
  isOpen: (key: string, depth: number) => boolean,
  limit: number,
  options: { closedTab: boolean },
): { rows: ListRow[]; shown: number } {
  const groups = new Map<string, { root: WorkItemListEntry; members: number; latest: number }>();
  for (const entry of tabRows) {
    const root = forest.rootOf(entry);
    const group = groups.get(root.id) ?? { root, members: 0, latest: Number.NEGATIVE_INFINITY };
    group.members += 1;
    group.latest = Math.max(group.latest, timeOf(entry.updatedAt));
    groups.set(root.id, group);
  }
  const recent = (a: { latest: number; root: WorkItemListEntry }, b: { latest: number; root: WorkItemListEntry }) =>
    b.latest - a.latest || a.root.id.localeCompare(b.root.id);
  const rank = (entry: WorkItemListEntry) => entry.rank ?? Number.POSITIVE_INFINITY;
  const mainlines = [...groups.values()]
    .filter((group) => group.root.kind === 'mainline')
    .sort((a, b) => rank(a.root) - rank(b.root) || recent(a, b));
  const others = [...groups.values()].filter((group) => group.root.kind !== 'mainline').sort(recent);

  const rows: ListRow[] = [];
  let shown = 0;
  const add = (group: { root: WorkItemListEntry; members: number }) => {
    const tree = forest.forestRows([group.root], { closed: options.closedTab ? 'list' : 'fold', isOpen });
    tree.forEach((row, at) => rows.push({ ...row, groupStart: at === 0 }));
    shown += group.members;
  };
  for (const group of mainlines) {
    if (shown >= limit) break;
    add(group);
  }
  if (others.length && shown < limit) {
    if (mainlines.length)
      rows.push({
        type: 'section',
        key: 'section:others',
        count: others.reduce((sum, group) => sum + group.members, 0),
        groupStart: true,
      });
    for (const group of others) {
      if (shown >= limit) break;
      add(group);
    }
  }
  return { rows, shown };
}

export function useDescendants(forest: ItemForest<WorkItemListEntry>) {
  return useMemo(() => {
    const cache = new Map<string, WorkItemListEntry[]>();
    return (id: string) => {
      let found = cache.get(id);
      if (!found) cache.set(id, (found = forest.descendantsOf(id)));
      return found;
    };
  }, [forest]);
}

type ItemListRow = Extract<ListRow, { type: 'item' }>;

const heading = (row: ItemListRow) => row.depth === 0 && row.hasChildren;

function SectionLabel({ row }: { row: Extract<ListRow, { type: 'section' }> }) {
  const m = useMessage();
  const locale = useLocale();
  return (
    <span className="flex items-baseline gap-[6px] text-meta">
      <span className="font-semibold text-text-secondary">{m(message('development.tree.otherItems', {}))}</span>
      <span className="text-text-muted">{formatNumber(row.count, locale)}</span>
    </span>
  );
}

function StageCell({ row, descendants }: { row: ItemListRow; descendants: WorkItemListEntry[] }) {
  const m = useMessage();
  if (row.entry.kind === 'mainline')
    return (
      <span className="whitespace-nowrap text-meta text-text-muted">
        {m(
          message('development.tree.openBelow', {
            count: descendants.filter((entry) => !isClosedStatus(entry.status)).length,
          }),
        )}
      </span>
    );
  return <ItemStageDot stage={row.entry.stage} />;
}

function RowTitle({ row, descendants }: { row: ItemListRow; descendants: WorkItemListEntry[] }) {
  const m = useMessage();
  const { entry } = row;
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-[8px] gap-y-[4px] py-[8px]">
      {entry.kind === 'mainline' && entry.rank !== undefined ? (
        <Pill sev="accent" className="shrink-0">
          {m(message('development.groups.rank', { rank: entry.rank }))}
        </Pill>
      ) : null}
      <TextLink
        intent="row"
        to={detailPath(entry.id)}
        className={cn(
          'min-w-0 break-words text-row',
          STRETCHED_LINK,
          heading(row) && 'font-semibold',
          row.context && 'text-text-muted hover:text-text-secondary',
        )}
      >
        {entry.title}
      </TextLink>
      <StageFlags entry={entry} />
      {row.hasChildren ? <ChildProgressBar entries={descendants} className="pl-[4px]" /> : null}
    </span>
  );
}

export function TreeTableBody({
  rows,
  now,
  descendants,
  onToggle,
}: {
  rows: ListRow[];
  now: Date;
  descendants: (id: string) => WorkItemListEntry[];
  onToggle: (key: string) => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  return (
    <tbody>
      {rows.map((row) => {
        if (row.type === 'section')
          return (
            <tr key={row.key} data-tree-section className="h-[32px] border-t border-border bg-canvas dark:bg-inset">
              <td colSpan={6} className="px-[16px]">
                <SectionLabel row={row} />
              </td>
            </tr>
          );
        if (row.type === 'closed')
          return (
            <tr key={row.key} data-tree-closed-row={row.parent} data-tree-depth={row.depth}>
              <td />
              <td />
              <td className="min-w-0 px-[8px] py-0">
                <span className="flex min-h-[36px] min-w-0 items-stretch">
                  <TreeCell row={row} onToggle={onToggle}>
                    <ClosedToggle row={row} onToggle={onToggle} />
                  </TreeCell>
                </span>
              </td>
              <td />
              <td />
              <td />
            </tr>
          );
        const { entry } = row;
        const updated = updatedLabel(entry.updatedAt, now, locale, m);
        const below = descendants(entry.id);
        return (
          <tr
            key={row.key}
            data-item-id={entry.id}
            data-item-status={entry.status}
            data-item-stage={entry.stage}
            data-tree-depth={row.depth}
            data-tree-context={row.context || undefined}
            className={cn(
              'h-[40px]',
              row.groupStart && 'border-t border-border',
              heading(row) && 'bg-canvas dark:bg-inset',
              ROW_HOVER,
            )}
          >
            <td className="py-[8px] pl-[16px] pr-[8px] font-mono text-meta text-text-secondary">{entry.id}</td>
            <td className="px-[8px]">
              <Pill>{m(KIND_LABELS[entry.kind])}</Pill>
            </td>
            <td className="min-w-0 px-[8px] py-0">
              <span className="flex min-h-[40px] min-w-0 items-stretch">
                <TreeCell row={row} onToggle={onToggle}>
                  <RowTitle row={row} descendants={below} />
                </TreeCell>
              </span>
            </td>
            <td className="px-[8px]">
              <StageCell row={row} descendants={below} />
            </td>
            <td className="px-[8px]">
              <span className="line-clamp-1 text-row text-text-secondary" title={entry.module}>
                {entry.module}
              </span>
            </td>
            <td
              className={cn(
                'py-[8px] pl-[8px] pr-[16px] text-right text-meta tabular-nums',
                updated.today ? 'text-text' : 'text-text-muted',
              )}
            >
              {updated.text}
            </td>
          </tr>
        );
      })}
    </tbody>
  );
}

export function TreeCardList({
  rows,
  descendants,
  onToggle,
}: {
  rows: ListRow[];
  descendants: (id: string) => WorkItemListEntry[];
  onToggle: (key: string) => void;
}) {
  const m = useMessage();
  return (
    <ul className="flex flex-col" data-development-cards>
      {rows.map((row) => {
        if (row.type === 'section')
          return (
            <li
              key={row.key}
              data-tree-section
              className="flex h-[32px] items-center border-t border-border bg-canvas px-[16px] dark:bg-inset"
            >
              <SectionLabel row={row} />
            </li>
          );
        if (row.type === 'closed')
          return (
            <li key={row.key} data-tree-closed-row={row.parent} className="flex min-h-[36px] items-stretch px-[16px]">
              <TreeCell row={row} onToggle={onToggle} corner={22}>
                <ClosedToggle row={row} onToggle={onToggle} />
              </TreeCell>
            </li>
          );
        const { entry } = row;
        const below = descendants(entry.id);
        return (
          <li
            key={row.key}
            data-card-item-id={entry.id}
            data-tree-depth={row.depth}
            data-tree-context={row.context || undefined}
            className={cn(
              'flex min-h-[56px] items-stretch px-[16px]',
              row.groupStart && 'border-t border-border',
              heading(row) && 'bg-canvas dark:bg-inset',
              ROW_HOVER,
            )}
          >
            <TreeCell row={row} onToggle={onToggle} corner={22}>
              <span className="flex min-w-0 flex-1 flex-col gap-[4px] py-[10px]">
                <span className="flex flex-wrap items-center gap-x-[8px] gap-y-[4px]">
                  {entry.kind === 'mainline' && entry.rank !== undefined ? (
                    <Pill sev="accent" className="shrink-0">
                      {m(message('development.groups.rank', { rank: entry.rank }))}
                    </Pill>
                  ) : null}
                  <TextLink
                    intent="row"
                    to={detailPath(entry.id)}
                    className={cn(
                      'min-w-0 break-words text-body',
                      STRETCHED_LINK,
                      heading(row) && 'font-semibold',
                      row.context && 'text-text-muted hover:text-text-secondary',
                    )}
                  >
                    {entry.title}
                  </TextLink>
                  <StageFlags entry={entry} />
                </span>
                {row.hasChildren ? <ChildProgressBar entries={below} /> : null}
                <span className="flex flex-wrap items-center gap-x-[12px] text-meta text-text-muted">
                  <StageCell row={row} descendants={below} />
                  <span className="font-mono">{entry.id}</span>
                  <span>{m(KIND_LABELS[entry.kind])}</span>
                  <span>{entry.module}</span>
                </span>
              </span>
            </TreeCell>
          </li>
        );
      })}
    </ul>
  );
}
