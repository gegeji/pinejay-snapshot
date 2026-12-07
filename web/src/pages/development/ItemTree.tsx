import { useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { formatNumber } from '../../../../src/shared/i18n/format';
import type { WorkItem, WorkItemListEntry } from '../../../../src/extensions/development/types';
import {
  CHILD_SEGMENTS,
  MAX_TREE_DEPTH,
  childProgress,
  childSegment,
  depthOf,
  isClosedStatus,
  parentProblem,
  type ChildSegment,
} from '../../../../src/extensions/development/tree';
import { Button, buttonClass } from '../../components/ui/Button';
import { Dialog, DialogActions, DialogDescription, DialogTitle } from '../../components/ui/Dialog';
import { Popover } from '../../components/ui/Popover';
import { Pill } from '../../components/ui/Pill';
import { SearchField } from '../../components/ui/TextField';
import { TextLink, textLinkClass } from '../../components/ui/TextLink';
import { WEBSITE_SESSION_PROVIDERS } from '../../hooks/useSession';
import { useLocale, useMessage } from '../../i18n';
import { apiFetch } from '../../lib/apiFetch';
import { cn } from '../../lib/cn';
import { useOptionalSessionContext } from '../../lib/session-context';
import { FLAG_LABELS, ItemStageDot, KIND_LABELS, detailPath, timeOf } from './shared';
import { ClosedToggle, TreeCell, useFolds, useForest, type ItemRow } from './tree/TreeCell';

export const SEGMENT_LABELS: Record<ChildSegment, MessageRef> = {
  done: message('development.tree.segment.done', {}),
  review: message('development.tree.segment.review', {}),
  'merged-unverified': message('development.tree.segment.mergedUnverified', {}),
  waiting: message('development.tree.segment.waiting', {}),
  todo: message('development.tree.segment.todo', {}),
  withdrawn: message('development.tree.segment.withdrawn', {}),
};

const STRIPES = 'repeating-linear-gradient(135deg, var(--idle) 0 1px, transparent 1px 2.83px)';
const SOLID: Partial<Record<ChildSegment, string>> = {
  done: 'bg-positive',
  review: 'bg-info',
  'merged-unverified': 'bg-danger',
  waiting: 'bg-warning',
  todo: 'bg-border-strong',
};

export function ChildProgressBar({
  entries,
  className,
}: {
  entries: Array<Pick<WorkItemListEntry, 'stage' | 'flags'>>;
  className?: string;
}) {
  const m = useMessage();
  const locale = useLocale();
  const progress = childProgress(entries);
  if (!progress.total) return null;
  const { counts } = progress;
  const shown = CHILD_SEGMENTS.filter((segment) => counts[segment]);
  const detail = shown.map((segment) =>
    m(message('development.tree.segmentCount', { label: m(SEGMENT_LABELS[segment]), count: counts[segment] })),
  );
  return (
    <span
      className={cn('inline-flex min-w-0 flex-wrap items-center gap-x-[10px] gap-y-[2px]', className)}
      data-child-progress
    >
      <span
        role="img"
        aria-label={detail.join('，')}
        className="flex h-[6px] w-[96px] shrink-0 gap-px overflow-hidden rounded-[3px] bg-hover"
      >
        {shown.map((segment) => (
          <span
            key={segment}
            data-segment={segment}
            data-count={formatNumber(counts[segment], locale)}
            style={{
              flexGrow: counts[segment],
              flexBasis: 0,
              ...(segment === 'withdrawn' ? { backgroundImage: STRIPES } : {}),
            }}
            className={cn('h-[6px] min-w-[3px]', SOLID[segment])}
          />
        ))}
      </span>
      {shown.map((segment, index) => (
        <span
          key={segment}
          data-legend={segment}
          className="inline-flex items-center gap-[4px] whitespace-nowrap text-meta text-text-muted"
        >
          <SegmentSwatch segment={segment} />
          {detail[index]}
        </span>
      ))}
    </span>
  );
}

function SegmentSwatch({ segment }: { segment: ChildSegment }) {
  if (segment === 'withdrawn')
    return (
      <span
        aria-hidden
        className="size-[8px] shrink-0 rounded-[1px] border border-idle"
        style={{ backgroundImage: STRIPES }}
      />
    );
  return <span aria-hidden className={cn('size-[6px] shrink-0 rounded-full', SOLID[segment])} />;
}

export function SegmentMark({ entry }: { entry: Pick<WorkItemListEntry, 'stage' | 'flags'> }) {
  const m = useMessage();
  const segment = childSegment(entry);
  if (segment === 'withdrawn')
    return (
      <span className="inline-flex items-center gap-[6px] text-meta text-text-secondary" data-segment-mark={segment}>
        <span aria-hidden className="size-[8px] shrink-0" style={{ backgroundImage: STRIPES }} />
        {m(SEGMENT_LABELS.withdrawn)}
      </span>
    );
  if (segment === 'merged-unverified')
    return (
      <span className="inline-flex items-center gap-[6px] text-meta text-text-secondary" data-segment-mark={segment}>
        <span aria-hidden className="size-[8px] shrink-0 rounded-full bg-danger" />
        {m(FLAG_LABELS['merged-unverified'])}
      </span>
    );
  return <ItemStageDot stage={entry.stage} className="gap-[6px]" />;
}

function ItemPicker({
  trigger,
  candidates,
  placeholder,
  clearLabel,
  onPick,
  disabled,
}: {
  trigger: ReactNode;
  candidates: Candidate[];
  placeholder: string;
  clearLabel?: string;
  onPick: (id: string | null) => void;
  disabled?: boolean;
}) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLocaleLowerCase();
  const shown = candidates
    .filter(({ entry }) => `${entry.id} ${entry.title} ${entry.module}`.toLocaleLowerCase().includes(needle))
    .slice(0, 30);
  const pick = (id: string | null) => {
    setOpen(false);
    setQuery('');
    onPick(id);
  };
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      trigger={trigger as ReactElement}
      initialFocus={input}
      className="flex w-[min(420px,calc(100vw-32px))] flex-col gap-[4px]"
    >
      <SearchField
        ref={input}
        aria-label={placeholder}
        placeholder={placeholder}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <ul className="flex max-h-[280px] flex-col overflow-y-auto" role="listbox" aria-label={placeholder}>
        {clearLabel ? (
          <li>
            <button
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => pick(null)}
              className="flex min-h-[30px] w-full items-center rounded-xs px-[8px] text-left text-row text-text-secondary outline-none hover:bg-hover focus-visible:bg-hover"
            >
              {clearLabel}
            </button>
          </li>
        ) : null}
        {shown.map(({ entry, tooDeep }) => (
          <li key={entry.id}>
            <button
              type="button"
              role="option"
              aria-selected={false}
              aria-disabled={tooDeep || undefined}
              disabled={tooDeep}
              data-candidate={entry.id}
              data-too-deep={tooDeep || undefined}
              onClick={() => pick(entry.id)}
              className="flex min-h-[30px] w-full items-center gap-[8px] rounded-xs px-[8px] py-[4px] text-left outline-none hover:bg-hover focus-visible:bg-hover disabled:hover:bg-transparent"
            >
              {entry.kind === 'mainline' ? <Pill className="shrink-0">{m(KIND_LABELS.mainline)}</Pill> : null}
              <span className={cn('min-w-0 flex-1 truncate text-row', tooDeep ? 'text-text-disabled' : 'text-text')}>
                {entry.title}
              </span>
              {tooDeep ? (
                <span className="shrink-0 text-caption text-text-muted">
                  {m(message('development.tree.tooDeep', {}))}
                </span>
              ) : (
                <span className="shrink-0 font-mono text-caption text-text-muted">{entry.id}</span>
              )}
            </button>
          </li>
        ))}
        {!shown.length ? (
          <li className="px-[8px] py-[6px] text-row text-text-muted">
            {m(message('development.tree.noCandidates', {}))}
          </li>
        ) : null}
      </ul>
    </Popover>
  );
}

function useCanDecide(): boolean {
  const session = useOptionalSessionContext();
  return !!session?.authenticated && WEBSITE_SESSION_PROVIDERS.includes(session.provider ?? '');
}

async function postTree(id: string, action: 'parent' | 'close', body: unknown): Promise<string | null> {
  try {
    const response = await apiFetch(`/api/runtime-board/development/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.ok) return null;
    const payload = (await response.json().catch(() => ({}))) as { detail?: string; error?: string };
    return payload.detail ?? payload.error ?? String(response.status);
  } catch (error) {
    return String(error);
  }
}

interface Candidate {
  entry: WorkItemListEntry;
  tooDeep: boolean;
}

function placement(
  child: Pick<WorkItem, 'id' | 'kind'>,
  parent: WorkItemListEntry,
  entries: WorkItemListEntry[],
): 'fits' | 'too-deep' | 'never' {
  if (child.kind === 'mainline' || child.id === parent.id || isClosedStatus(parent.status)) return 'never';
  const problem = parentProblem<WorkItemListEntry>(child, parent, entries);
  if (problem === null) return 'fits';
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const above = new Set<string>();
  for (let up: string | undefined = parent.id; up !== undefined && !above.has(up); up = byId.get(up)?.parent)
    above.add(up);
  return above.has(child.id) ? 'never' : 'too-deep';
}

function candidates(pairs: Array<[WorkItemListEntry, 'fits' | 'too-deep' | 'never']>): Candidate[] {
  return pairs
    .filter(([, fit]) => fit !== 'never')
    .map(([entry, fit]) => ({ entry, tooDeep: fit === 'too-deep' }))
    .sort(
      (a, b) =>
        Number(a.tooDeep) - Number(b.tooDeep) ||
        Number(b.entry.kind === 'mainline') - Number(a.entry.kind === 'mainline') ||
        timeOf(b.entry.updatedAt) - timeOf(a.entry.updatedAt),
    );
}

export function ParentFact({
  item,
  entries,
  onChanged,
}: {
  item: WorkItem;
  entries: WorkItemListEntry[];
  onChanged: () => Promise<void>;
}) {
  const m = useMessage();
  const canDecide = useCanDecide();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const parent = item.parent ? entries.find((entry) => entry.id === item.parent) : undefined;
  const options = useMemo(
    () =>
      candidates(
        entries
          .filter((entry) => entry.id !== item.parent)
          .map(
            (entry) => [entry, placement(item, entry, entries)] as [WorkItemListEntry, ReturnType<typeof placement>],
          ),
      ),
    [item, entries],
  );
  if (item.kind === 'mainline') return null;

  async function change(next: string | null) {
    setBusy(true);
    setFailure(null);
    const error = await postTree(item.id, 'parent', { parent: next });
    if (error) setFailure(error);
    else await onChanged();
    setBusy(false);
  }

  return (
    <div
      data-parent-fact
      className="flex min-w-0 flex-col gap-[2px] max-md:col-span-2 max-md:border-b max-md:border-border max-md:pb-[10px] md:max-w-[340px]"
    >
      <span className="text-caption text-text-muted">{m(message('development.tree.parent', {}))}</span>
      <span className="flex min-w-0 items-baseline gap-[12px]">
        {parent ? (
          <TextLink
            intent="plain"
            to={detailPath(parent.id)}
            title={parent.title}
            className="min-w-0 truncate text-row"
          >
            {parent.title}
          </TextLink>
        ) : (
          <span className="min-w-0 truncate text-row text-text-muted">
            {item.parent ?? m(message('development.tree.noParent', {}))}
          </span>
        )}
        {canDecide && !isClosedStatus(item.status) ? (
          <ItemPicker
            disabled={busy}
            candidates={options}
            placeholder={m(message('development.tree.parentSearch', {}))}
            clearLabel={item.parent ? m(message('development.tree.parentClear', {})) : undefined}
            onPick={(next) => void change(next)}
            trigger={
              <button type="button" className={textLinkClass('action', 'shrink-0 text-meta')} data-parent-picker>
                {m(message('development.tree.parentChange', {}))}
              </button>
            }
          />
        ) : null}
      </span>
      {failure ? (
        <p className="text-meta text-danger-text" role="alert">
          {m(message('development.tree.changeFailed', {}))} {failure}
        </p>
      ) : null}
    </div>
  );
}

export function AddChildButton({
  item,
  entries,
  onChanged,
}: {
  item: WorkItem;
  entries: WorkItemListEntry[];
  onChanged: () => Promise<void>;
}) {
  const m = useMessage();
  const canDecide = useCanDecide();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const self = entries.find((entry) => entry.id === item.id);
  const level = depthOf(item.id, (id) =>
    id === item.id ? item.parent : entries.find((entry) => entry.id === id)?.parent,
  );
  const room = level < MAX_TREE_DEPTH && !isClosedStatus(item.status);
  const options = useMemo(
    () =>
      room && self
        ? candidates(
            entries
              .filter((entry) => entry.parent !== item.id && !isClosedStatus(entry.status))
              .map(
                (entry) =>
                  [entry, placement(entry, self, entries)] as [WorkItemListEntry, ReturnType<typeof placement>],
              ),
          )
        : [],
    [room, self, entries, item.id],
  );
  if (!room || !canDecide) return null;

  async function adopt(child: string | null) {
    if (!child) return;
    setBusy(true);
    setFailure(null);
    const error = await postTree(child, 'parent', { parent: item.id });
    if (error) setFailure(error);
    else await onChanged();
    setBusy(false);
  }

  return (
    <span className="inline-flex items-center gap-[8px]">
      <ItemPicker
        disabled={busy}
        candidates={options}
        placeholder={m(message('development.tree.addChildSearch', {}))}
        onPick={(id) => void adopt(id)}
        trigger={
          <button type="button" className={textLinkClass('action', 'text-row')} data-add-child>
            {m(message('development.tree.addChild', {}))}
          </button>
        }
      />
      {failure ? (
        <span className="text-meta text-danger-text" role="alert">
          {m(message('development.tree.changeFailed', {}))} {failure}
        </span>
      ) : null}
    </span>
  );
}

export function ChildTree({
  rows,
  onToggle,
  framed = true,
}: {
  rows: ItemRow[];
  onToggle: (key: string) => void;
  framed?: boolean;
}) {
  return (
    <div
      data-child-tree
      className={cn(
        'flex flex-col',
        framed && 'overflow-hidden rounded-md bg-surface shadow-[inset_0_0_0_1px_var(--border)]',
      )}
    >
      {rows.map((row) => {
        if (row.type === 'closed')
          return (
            <div key={row.key} data-tree-closed-row={row.parent} className="flex min-h-[36px] items-stretch px-[12px]">
              <TreeCell row={row} onToggle={onToggle}>
                <ClosedToggle row={row} onToggle={onToggle} />
              </TreeCell>
            </div>
          );
        const { entry } = row;
        const withdrawn = childSegment(entry) === 'withdrawn';
        return (
          <div
            key={row.key}
            data-child-id={entry.id}
            data-segment={childSegment(entry)}
            className="relative flex min-h-[36px] items-stretch gap-x-[12px] px-[12px] transition-colors hover:bg-hover"
          >
            <TreeCell row={row} onToggle={onToggle}>
              <span className="flex min-w-0 flex-1 items-center py-[8px]">
                <TextLink
                  intent="row"
                  to={detailPath(entry.id)}
                  title={entry.title}
                  className={cn(
                    'min-w-0 truncate text-row after:absolute after:inset-0',
                    (withdrawn || row.context) && 'text-text-muted',
                    withdrawn && 'line-through',
                  )}
                >
                  {entry.title}
                </TextLink>
              </span>
            </TreeCell>
            <span className="flex w-[120px] shrink-0 items-center max-md:w-auto">
              <SegmentMark entry={entry} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ChildrenSection({
  item,
  entries,
  onChanged,
}: {
  item: WorkItem;
  entries: WorkItemListEntry[];
  onChanged: () => Promise<void>;
}) {
  const m = useMessage();
  const locale = useLocale();
  const forest = useForest(entries);
  const folds = useFolds();
  const all = forest.descendantsOf(item.id);
  if (!all.length) return null;
  const rows = forest.subtreeRows(item.id, { closed: 'fold', isOpen: folds.isOpen });
  const allDone = all.every((entry) => isClosedStatus(entry.status)) && !isClosedStatus(item.status);
  return (
    <section data-children className="flex shrink-0 flex-col gap-[8px]">
      <div className="flex min-h-[20px] flex-wrap items-center gap-x-[10px] gap-y-[4px]">
        <h2 className="text-row font-semibold text-text">{m(message('development.tree.children', {}))}</h2>
        <span className="text-row text-text-muted">{formatNumber(all.length, locale)}</span>
        <ChildProgressBar entries={all} className="max-md:order-last max-md:basis-full" />
        {allDone ? <Pill sev="success">{m(message('development.tree.allDone', {}))}</Pill> : null}
        <span className="flex-1" />
        <AddChildButton item={item} entries={entries} onChanged={onChanged} />
      </div>
      <ChildTree rows={rows} onToggle={folds.toggle} />
    </section>
  );
}

export function CloseMainlineButton({
  item,
  entries,
  onChanged,
}: {
  item: WorkItem;
  entries: WorkItemListEntry[];
  onChanged: () => Promise<void>;
}) {
  const m = useMessage();
  const canDecide = useCanDecide();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const forest = useForest(entries);
  const folds = useFolds();
  const openBelow = forest.descendantsOf(item.id).filter((entry) => !isClosedStatus(entry.status));
  const openIds = new Set(openBelow.map((entry) => entry.id));
  const movable = openBelow.filter((entry) => !entry.parent || !openIds.has(entry.parent));
  const tree = new Set([item.id, ...forest.descendantsOf(item.id).map((entry) => entry.id)]);
  const targets = candidates(
    entries
      .filter((target) => !tree.has(target.id) && !isClosedStatus(target.status))
      .map((target) => {
        const fits = movable.map((entry) => placement(entry, target, entries));
        const fit = fits.includes('never') ? 'never' : fits.includes('too-deep') ? 'too-deep' : 'fits';
        return [target, fit] as [WorkItemListEntry, ReturnType<typeof placement>];
      }),
  );
  if (item.kind !== 'mainline' || item.status !== 'ready' || !canDecide) return null;

  async function close(body: { children: 'keep' | 'withdraw' | 'move'; moveTo?: string }) {
    setBusy(true);
    setFailure(null);
    const error = await postTree(item.id, 'close', body);
    setBusy(false);
    if (error) {
      setFailure(error);
      return;
    }
    setOpen(false);
    await onChanged();
  }

  return (
    <>
      <Button
        variant="secondary"
        onClick={() => setOpen(true)}
        className="max-md:h-[44px] max-md:w-full"
        data-close-item
      >
        {m(message('development.tree.close', {}))}
      </Button>
      {open ? (
        <Dialog
          onClose={() => setOpen(false)}
          dismissible={!busy}
          className={cn('max-h-[calc(100dvh-32px)]', openBelow.length && 'md:w-[560px] gap-4 p-6')}
          popupData={{ 'data-close-dialog': openBelow.length ? 'blocked' : 'confirm' }}
        >
          {openBelow.length ? (
            <>
              <DialogTitle>{m(message('development.tree.closeBlockedTitle', { count: openBelow.length }))}</DialogTitle>
              <DialogDescription className="text-body">
                {m(message('development.tree.closeBlockedBody', { title: item.title, count: openBelow.length }))}
              </DialogDescription>
              <div className="min-h-0 shrink overflow-y-auto" data-close-list>
                <ChildTree
                  rows={forest.subtreeRows(item.id, { closed: 'hide', isOpen: folds.isOpen })}
                  onToggle={folds.toggle}
                />
              </div>
            </>
          ) : (
            <>
              <DialogTitle>{m(message('development.tree.closeConfirmTitle', { title: item.title }))}</DialogTitle>
              <DialogDescription>{m(message('development.tree.closeConfirmBody', {}))}</DialogDescription>
            </>
          )}
          {failure ? (
            <p className="text-meta text-danger-text" role="alert">
              {m(message('development.tree.closeFailed', {}))} {failure}
            </p>
          ) : null}
          <DialogActions className="max-md:flex-col-reverse max-md:items-stretch">
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              {m(message('development.tree.cancel', {}))}
            </Button>
            {openBelow.length ? (
              <>
                <ItemPicker
                  disabled={busy}
                  candidates={targets}
                  placeholder={m(message('development.tree.moveTitle', {}))}
                  onPick={(target) => target && void close({ children: 'move', moveTo: target })}
                  trigger={
                    <button
                      type="button"
                      className={buttonClass({ variant: 'secondary' })}
                      title={m(message('development.tree.moveHint', { count: movable.length }))}
                    >
                      {m(message('development.tree.closeMove', {}))}
                    </button>
                  }
                />
                <Button variant="danger-confirm" disabled={busy} onClick={() => void close({ children: 'withdraw' })}>
                  {m(message('development.tree.closeWithdraw', {}))}
                </Button>
              </>
            ) : (
              <Button variant="primary" disabled={busy} onClick={() => void close({ children: 'keep' })}>
                {m(message('development.tree.closeConfirm', {}))}
              </Button>
            )}
          </DialogActions>
        </Dialog>
      ) : null}
    </>
  );
}
