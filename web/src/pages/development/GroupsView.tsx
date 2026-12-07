import { useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { BackLink } from '../../components/ui/BackLink';
import { useIsNarrow } from '../../components/ui/PageScaffold';
import { EmptyState } from '../../components/ui/Notice';
import { Pill } from '../../components/ui/Pill';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { TextLink } from '../../components/ui/TextLink';
import { useFetchJson } from '../../hooks/useFetchJson';
import { cn } from '../../lib/cn';
import { useLocale, useMessage } from '../../i18n';
import { formatNumber } from '../../../../src/shared/i18n/format';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type { MainlineProgress, PauseKind, WorkItemListEntry } from '../../../../src/extensions/development/types';
import { isClosedStatus } from '../../../../src/extensions/development/tree';
import type { GroupRow, GroupedView, MainlineGroup, ModuleGroup } from '../../../../src/extensions/development/groups';
import type { ItemForest } from '../../../../src/extensions/development/tree-rows';
import {
  CopyIdButton,
  ItemStageDot,
  KIND_LABELS,
  WAIT_LABELS,
  detailPath,
  timeOf,
  updatedLabel,
  verdictLabel,
} from './shared';
import { ClosedToggle, TREE_RULE, TreeCell, useFolds, useForest, type ItemRow } from './tree/TreeCell';

const MODULE_PREVIEW = 4;
const UNASSIGNED = '_unassigned';
const OLD_DAYS = 30;

const PROGRESS_LABELS: Record<MainlineProgress, MessageRef> = {
  closed: message('development.groups.progress.closed', {}),
  withdrawn: message('development.groups.progress.withdrawn', {}),
  empty: message('development.groups.progress.empty', {}),
  completed: message('development.groups.progress.completed', {}),
  'in-progress': message('development.groups.progress.inProgress', {}),
  paused: message('development.groups.progress.paused', {}),
  pending: message('development.groups.progress.pending', {}),
};
const PROGRESS_TONES: Record<MainlineProgress, StatusTone> = {
  closed: 'idle',
  withdrawn: 'idle',
  empty: 'idle',
  completed: 'positive',
  'in-progress': 'info',
  paused: 'warning',
  pending: 'idle',
};
const PAUSE_LABELS: Record<PauseKind, MessageRef> = {
  'waiting-user': message('development.pause.kind.waitingUser', {}),
  'waiting-external': message('development.pause.kind.waitingExternal', {}),
  'waiting-item': message('development.pause.kind.waitingItem', {}),
};

interface Searchable {
  id: string;
  title: string;
  module: string;
  impact: string;
  kind: string;
  moduleKey?: string | null;
}
const matches = (entry: Searchable, kind: string, needle: string) =>
  (!kind || entry.kind === kind) &&
  `${entry.id} ${entry.title} ${entry.module} ${entry.impact} ${entry.moduleKey ?? ''}`
    .toLocaleLowerCase()
    .includes(needle);

export function filterGrouped(data: GroupedView, kind: string, search: string) {
  const needle = search.toLocaleLowerCase();
  const keep = (entry: GroupRow) => matches(entry, kind, needle);
  const mainlines = data.mainlines
    .map((group) => ({ ...group, rows: group.rows.filter(keep) }))
    .filter((group) => group.rows.length);
  const modules = data.modules
    .map((group) => ({ ...group, rows: group.rows.filter(keep) }))
    .filter((group) => group.rows.length);
  const total = [...mainlines, ...modules].reduce((sum, group) => sum + group.rows.length, 0);
  return { mainlines, modules, total };
}

const moduleParam = (group: ModuleGroup) => group.moduleKey ?? UNASSIGNED;

type Selection = { type: 'mainline'; group: MainlineGroup } | { type: 'module'; group: ModuleGroup };

export function GroupsView({
  kind,
  search,
  items,
  now,
  grouped,
}: {
  kind: string;
  search: string;
  items: WorkItemListEntry[];
  now: Date;
  grouped: { data: GroupedView | null; error: Error | null };
}) {
  const m = useMessage();
  const locale = useLocale();
  const result = grouped;
  const [params, setParams] = useSearchParams();
  const catalog = useFetchJson<{ chapters: Array<{ collection: string; slug: string; title: string }> }>(
    '/api/runtime-board/handbook',
  );
  const [override, setOverride] = useState<Record<string, boolean>>({});
  const [allModules, setAllModules] = useState(false);
  const moduleTitles = useMemo(
    () =>
      new Map(
        (catalog.data?.chapters ?? [])
          .filter((chapter) => chapter.collection === 'system')
          .map((chapter) => [chapter.slug, chapter.title]),
      ),
    [catalog.data],
  );
  const byId = useMemo(() => new Map(items.map((entry) => [entry.id, entry])), [items]);
  const forest = useForest(items);
  const folds = useFolds();
  const view = useMemo(() => {
    if (!result.data) return null;
    return filterGrouped(result.data, kind, search);
  }, [result.data, kind, search]);

  if (result.error)
    return (
      <p className="text-row text-danger-text">
        {m(message('development.loadFailed', { error: result.error.message }))}
      </p>
    );
  if (!view) return <p className="py-[24px] text-row text-text-muted">{m(message('development.loading', {}))}</p>;
  if (!view.total)
    return (
      <EmptyState
        title={result.data?.total ? m(message('development.noMatch', {})) : m(message('development.groups.empty', {}))}
      />
    );

  const groupParam = params.get('group');
  const moduleKeyParam = params.get('module');
  let selection: Selection | null = null;
  if (groupParam !== null) {
    const group = view.mainlines.find((entry) => entry.id === groupParam);
    if (group) selection = { type: 'mainline', group };
  } else if (moduleKeyParam !== null) {
    const group = view.modules.find((entry) => moduleParam(entry) === moduleKeyParam);
    if (group) selection = { type: 'module', group };
  }
  const fallback: Selection | null = view.mainlines[0]
    ? { type: 'mainline', group: view.mainlines[0] }
    : view.modules[0]
      ? { type: 'module', group: view.modules[0] }
      : null;
  const shown = selection ?? fallback;
  const keyOf = (entry: Selection) =>
    entry.type === 'mainline' ? entry.group.id : `module:${moduleParam(entry.group)}`;
  const selectedKey = shown ? keyOf(shown) : null;
  const paneOpen = selection !== null;
  const assigned = view.modules.filter((group) => group.moduleKey !== null);
  const unassigned = view.modules.find((group) => group.moduleKey === null);
  const shownModules = allModules ? assigned : assigned.slice(0, MODULE_PREVIEW);
  const moduleRowCount = view.modules.reduce((sum, group) => sum + group.rows.length, 0);
  const moduleTitle = (group: ModuleGroup) =>
    group.moduleKey === null
      ? m(message('development.groups.noModule', {}))
      : (moduleTitles.get(group.moduleKey) ?? group.moduleKey);

  function select(key: string, next: Record<string, string>) {
    setOverride((current) => ({ ...current, [key]: true }));
    const nextParams = new URLSearchParams(params);
    nextParams.delete('group');
    nextParams.delete('module');
    for (const [name, value] of Object.entries(next)) nextParams.set(name, value);
    setParams(nextParams);
  }
  const isOpen = (key: string) => override[key] ?? key === selectedKey;
  const toggle = (key: string) => setOverride((current) => ({ ...current, [key]: !isOpen(key) }));
  function back() {
    const next = new URLSearchParams(params);
    next.delete('group');
    next.delete('module');
    setParams(next);
  }

  const needle = search.toLocaleLowerCase();
  const include = (entry: WorkItemListEntry) => matches(entry, kind, needle);
  const rowsOf = (group: MainlineGroup | ModuleGroup): ItemRow[] =>
    group.kind === 'mainline'
      ? forest.subtreeRows(group.id, { closed: 'fold', isOpen: folds.isOpen, include })
      : forest.groupRows(
          group.roots.map((id) => byId.get(id)).filter((entry) => entry !== undefined),
          `module:${moduleParam(group)}`,
          { closed: 'fold', isOpen: folds.isOpen, include },
        );
  const extras = new Map(
    [...view.mainlines, ...view.modules].flatMap((group) => group.rows.map((row) => [row.id, row])),
  );

  const treeRow = (opts: {
    key: string;
    selected: boolean;
    lead?: ReactNode;
    title: string;
    count: number;
    onSelect: () => void;
    hasRows: boolean;
  }) => {
    const open = isOpen(opts.key);
    return (
      <div
        data-tree-row={opts.key}
        className={cn(
          'relative flex h-[36px] shrink-0 items-center gap-[6px] rounded-sm px-[12px]',
          opts.selected ? 'bg-item-current' : 'hover:bg-hover',
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-label={m(message(open ? 'development.groups.collapse' : 'development.groups.expand', {}))}
          onClick={() => toggle(opts.key)}
          className="focus-ring flex size-[16px] shrink-0 items-center justify-center rounded-xs text-text-secondary outline-none"
        >
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        </button>
        {open && opts.hasRows ? (
          <span aria-hidden data-tree-stem className={cn(TREE_RULE, 'left-[20px] -bottom-[2px] top-[calc(50%+8px)]')} />
        ) : null}
        <button
          type="button"
          aria-current={opts.selected ? 'true' : undefined}
          onClick={opts.onSelect}
          className="focus-ring flex min-w-0 grow items-center gap-[6px] rounded-xs text-left outline-none"
        >
          {opts.lead}
          <span
            title={opts.title}
            className={cn('min-w-0 grow truncate text-row text-text', opts.selected ? 'font-semibold' : 'font-medium')}
          >
            {opts.title}
          </span>
          <span className="w-[32px] shrink-0 text-right text-meta text-text-secondary" data-group-count>
            {formatNumber(opts.count, locale)}
          </span>
        </button>
      </div>
    );
  };

  const children = (rows: ItemRow[]) => (
    <div className="flex flex-col">
      {rows.map((row) =>
        row.type === 'closed' ? (
          <div
            key={row.key}
            data-tree-closed-row={row.parent}
            className="flex h-[36px] shrink-0 items-stretch pl-[15px] pr-[12px]"
          >
            <TreeCell row={row} onToggle={folds.toggle}>
              <ClosedToggle row={row} onToggle={folds.toggle} />
            </TreeCell>
          </div>
        ) : (
          <div
            key={row.key}
            data-item-id={row.entry.id}
            data-tree-depth={row.depth}
            className="relative flex h-[36px] shrink-0 items-stretch rounded-sm pl-[15px] pr-[12px] transition-colors hover:bg-hover"
          >
            <TreeCell row={row} onToggle={folds.toggle}>
              <span className="flex min-w-0 grow items-center gap-[6px]">
                <TextLink
                  intent="row"
                  to={detailPath(row.entry.id)}
                  title={row.entry.title}
                  className={cn(
                    'min-w-0 grow truncate text-row after:absolute after:inset-0',
                    row.context && 'text-text-muted hover:text-text-secondary',
                  )}
                >
                  {row.entry.title}
                </TextLink>
                <span className="flex shrink-0 items-center gap-[6px]">
                  <ItemStageDot stage={row.entry.stage} />
                </span>
              </span>
            </TreeCell>
          </div>
        ),
      )}
    </div>
  );

  const tree = (
    <div
      className={cn(
        'flex flex-col gap-[2px] p-[8px] md:w-[380px] md:shrink-0 md:border-r md:border-border',
        paneOpen && 'max-md:hidden',
      )}
    >
      <div className="flex items-baseline gap-[6px] px-[12px] py-[6px] text-meta">
        <span className="font-semibold text-text-secondary">{m(message('development.groups.mainlinesLabel', {}))}</span>
        <span className="text-text-muted">
          {m(message('development.groups.mainlinesHint', { count: view.mainlines.length }))}
        </span>
      </div>
      {view.mainlines.map((group) => (
        <div key={group.id} data-mainline-group={group.id} className="flex flex-col gap-[2px]">
          {treeRow({
            key: group.id,
            selected: selectedKey === group.id,
            title: group.title,
            count: group.rows.length,
            lead: (
              <Pill sev="accent" className="shrink-0">
                {group.rank === null
                  ? m(message('development.kind.mainline', {}))
                  : m(message('development.groups.rank', { rank: group.rank }))}
              </Pill>
            ),
            onSelect: () => select(group.id, { group: group.id }),
            hasRows: true,
          })}
          {isOpen(group.id) ? children(rowsOf(group)) : null}
        </div>
      ))}
      {view.modules.length ? (
        <>
          <div className="flex items-baseline gap-[6px] px-[12px] pb-[6px] pt-[14px] text-meta">
            <span className="font-semibold text-text-secondary">{m(message('development.groups.modules', {}))}</span>
            <span className="text-text-muted">
              {m(message('development.groups.modulesHint', { count: moduleRowCount }))}
            </span>
          </div>
          <div data-module-groups className="flex flex-col gap-[2px]">
            {[...shownModules, ...(unassigned ? [unassigned] : [])].map((group) => {
              const key = `module:${moduleParam(group)}`;
              return (
                <div key={key} data-module-group={group.moduleKey ?? ''} className="flex flex-col gap-[2px]">
                  {treeRow({
                    key,
                    selected: selectedKey === key,
                    title: moduleTitle(group),
                    count: group.rows.length,
                    onSelect: () => select(key, { module: moduleParam(group) }),
                    hasRows: true,
                  })}
                  {isOpen(key) ? children(rowsOf(group)) : null}
                </div>
              );
            })}
            {assigned.length > shownModules.length ? (
              <TextLink intent="action" onClick={() => setAllModules(true)} className="mx-[12px] my-[4px] self-start">
                {m(message('development.groups.moreModules', { count: assigned.length - shownModules.length }))}
              </TextLink>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );

  const pane = shown ? (
    <section
      data-development-pane={selectedKey}
      className={cn(
        'flex min-w-0 flex-1 flex-col gap-[20px] px-[16px] pb-[20px] pt-[16px] md:px-[24px] md:pt-[22px]',
        !paneOpen && 'max-md:hidden',
      )}
    >
      <BackLink onClick={back} className="md:hidden">
        {m(message('development.title', {}))}
      </BackLink>
      {shown.type === 'mainline' ? (
        <MainlinePane
          group={shown.group}
          rows={rowsOf(shown.group)}
          mainline={byId.get(shown.group.id)}
          forest={forest}
          extras={extras}
          onToggle={folds.toggle}
          now={now}
        />
      ) : (
        <>
          <div className="flex flex-col gap-[2px]">
            <h2 className="text-h2 text-text">{moduleTitle(shown.group)}</h2>
            <span className="flex flex-wrap gap-x-[12px] text-meta text-text-muted">
              <span>{m(message('development.groups.items', { count: shown.group.rows.length }))}</span>
              <span>{m(message('development.groups.oldest', { days: shown.group.oldestDays }))}</span>
            </span>
          </div>
          <SubItemTable rows={rowsOf(shown.group)} forest={forest} extras={extras} onToggle={folds.toggle} now={now} />
        </>
      )}
    </section>
  ) : null;

  return (
    <div
      data-development-groups
      className="flex min-w-0 flex-col overflow-clip rounded-[12px] border border-border bg-surface md:flex-row md:items-stretch"
    >
      {tree}
      {pane}
    </div>
  );
}

function MainlinePane({
  group,
  rows,
  mainline,
  forest,
  extras,
  onToggle,
  now,
}: {
  group: MainlineGroup;
  rows: ItemRow[];
  mainline: WorkItemListEntry | undefined;
  forest: ItemForest<WorkItemListEntry>;
  extras: Map<string, GroupRow>;
  onToggle: (key: string) => void;
  now: Date;
}) {
  const m = useMessage();
  const locale = useLocale();
  const below = forest.descendantsOf(group.id);
  const oldest = Math.max(0, ...group.rows.map((row) => row.ageDays));
  const latest =
    mainline?.updatedAt ??
    below
      .map((entry) => entry.updatedAt)
      .filter(Boolean)
      .sort((a, b) => timeOf(b) - timeOf(a))[0];
  return (
    <>
      <div className="flex items-start gap-[12px]">
        <div className="flex min-w-0 grow flex-col gap-[2px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <Pill sev="accent">
              {group.rank === null
                ? m(message('development.kind.mainline', {}))
                : m(message('development.groups.rank', { rank: group.rank }))}
            </Pill>
            <h2 className="text-h2 text-text [overflow-wrap:anywhere]">{group.title}</h2>
          </div>
          <div className="flex items-center gap-[4px] text-meta text-text-secondary">
            <span className="font-mono">{group.id}</span>
            <CopyIdButton id={group.id} />
          </div>
        </div>
        <TextLink intent="go" to={detailPath(group.id)} className="shrink-0">
          {m(message('development.groups.openDetail', {}))}
        </TextLink>
      </div>
      <dl className="flex flex-wrap gap-x-[32px] gap-y-[12px]">
        <Fact label={m(message('development.groups.progressLabel', {}))}>
          <StatusDot tone={PROGRESS_TONES[group.progress]} className="text-row text-text">
            {m(PROGRESS_LABELS[group.progress])}
          </StatusDot>
        </Fact>
        <Fact label={m(message('development.groups.subitems', {}))}>
          {m(message('development.groups.subitemsCount', { count: below.length, open: group.rows.length }))}
        </Fact>
        <Fact label={m(message('development.groups.nextStep', {}))}>
          {group.next ? (
            <TextLink intent="inline" to={detailPath(group.next.id)} data-mainline-next>
              {group.next.title}
            </TextLink>
          ) : (
            <span className="text-text-muted" data-mainline-next>
              {m(message('development.none', {}))}
            </span>
          )}
        </Fact>
        <Fact label={m(message('development.groups.oldestLabel', {}))}>
          {m(message('development.groups.age', { days: oldest }))}
        </Fact>
        {latest ? (
          <Fact label={m(message('development.fact.updated', {}))}>{updatedLabel(latest, now, locale, m).text}</Fact>
        ) : null}
      </dl>
      {mainline?.purpose ? (
        <p className="max-w-[760px] text-body text-text [overflow-wrap:anywhere]">{mainline.purpose}</p>
      ) : null}
      <div className="flex flex-col gap-[8px]">
        <div className="flex items-baseline gap-[6px]">
          <h3 className="text-row font-semibold text-text">{m(message('development.groups.subitems', {}))}</h3>
          <span className="text-row text-text-muted">{formatNumber(below.length, locale)}</span>
          <span className="grow" />
          <span className="text-meta text-text-muted">{m(message('development.groups.subitemsHint', {}))}</span>
        </div>
        <SubItemTable rows={rows} forest={forest} extras={extras} onToggle={onToggle} now={now} />
      </div>
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-[2px]">
      <dt className="text-caption text-text-muted">{label}</dt>
      <dd className="min-h-[18px] text-row text-text">{children}</dd>
    </div>
  );
}

export function SubItemTable({
  rows,
  forest,
  extras,
  onToggle,
  now,
}: {
  rows: ItemRow[];
  forest: ItemForest<WorkItemListEntry>;
  extras: Map<string, GroupRow>;
  onToggle: (key: string) => void;
  now: Date;
}) {
  const m = useMessage();
  const locale = useLocale();
  const narrow = useIsNarrow();
  const corner = narrow ? 17 : undefined;
  return (
    <div data-sub-items className="flex flex-col rounded-md p-[4px] shadow-[inset_0_0_0_1px_var(--border)]">
      <div className="hidden h-[28px] items-center gap-[12px] px-[12px] text-caption text-text-muted md:flex">
        <span className="w-[72px] shrink-0">{m(message('development.column.status', {}))}</span>
        <span className="w-[52px] shrink-0">{m(message('development.column.kind', {}))}</span>
        <span className="min-w-0 grow">{m(message('development.column.item', {}))}</span>
        <span className="w-[104px] shrink-0">{m(message('development.column.id', {}))}</span>
        <span className="w-[84px] shrink-0 text-right">{m(message('development.column.updated', {}))}</span>
      </div>
      {rows.map((row) => {
        if (row.type === 'closed')
          return (
            <div
              key={row.key}
              data-tree-closed-row={row.parent}
              className="flex min-h-[36px] items-stretch gap-x-[12px] px-[12px]"
            >
              <span className="hidden w-[72px] shrink-0 md:block" />
              <span className="hidden w-[52px] shrink-0 md:block" />
              <TreeCell row={row} onToggle={onToggle} corner={corner}>
                <ClosedToggle row={row} onToggle={onToggle} />
              </TreeCell>
            </div>
          );
        const { entry } = row;
        const extra = extras.get(entry.id);
        const closed = isClosedStatus(entry.status);
        const below = row.hasChildren ? forest.descendantsOf(entry.id) : [];
        return (
          <div
            key={row.key}
            data-sub-item={entry.id}
            data-item-status={entry.status}
            data-item-stage={entry.stage}
            className="relative flex min-h-[36px] items-stretch gap-x-[12px] rounded-sm px-[12px] transition-colors hover:bg-hover"
          >
            <span className="hidden w-[72px] shrink-0 items-center md:flex">
              <ItemStageDot stage={entry.stage} />
            </span>
            <span className="hidden w-[52px] shrink-0 items-center text-meta text-text-secondary md:flex">
              {m(KIND_LABELS[entry.kind])}
            </span>
            <TreeCell row={row} onToggle={onToggle} corner={corner}>
              <span className="flex min-w-0 flex-1 flex-col justify-center gap-[2px] py-[8px] md:py-[6px]">
                <span className="flex min-w-0 flex-wrap items-center gap-x-[8px] gap-y-[2px]">
                  <TextLink
                    intent="row"
                    to={detailPath(entry.id)}
                    className={cn(
                      'min-w-0 text-row after:absolute after:inset-0',
                      (closed || row.context) && 'text-text-secondary hover:text-text-secondary',
                    )}
                  >
                    {entry.title}
                  </TextLink>
                  {below.length ? (
                    <span className="text-meta text-text-muted" data-sub-item-below>
                      {m(
                        message('development.groups.subitemsCount', {
                          count: below.length,
                          open: below.filter((item) => !isClosedStatus(item.status)).length,
                        }),
                      )}
                    </span>
                  ) : null}
                  {extra?.pause ? <Pill>{m(PAUSE_LABELS[extra.pause])}</Pill> : null}
                  {extra?.affectsSystem ? (
                    <Pill>{m(message('development.groups.affectsSystem', {}))}</Pill>
                  ) : extra?.candidate ? (
                    <span data-verdict={extra.verdict ?? ''}>
                      <Pill>{verdictLabel(extra, m)}</Pill>
                    </span>
                  ) : null}
                  {extra && extra.ageDays >= OLD_DAYS ? (
                    <span data-age>
                      <Pill>{m(message('development.groups.age', { days: extra.ageDays }))}</Pill>
                    </span>
                  ) : null}
                  {extra?.waits.map((wait) => (
                    <span key={wait} data-wait={wait}>
                      <Pill>{m(WAIT_LABELS[wait])}</Pill>
                    </span>
                  ))}
                </span>
                <span className="flex flex-wrap items-center gap-x-[12px] text-meta text-text-muted md:hidden">
                  <ItemStageDot stage={entry.stage} />
                  <span>{m(KIND_LABELS[entry.kind])}</span>
                  <span className="font-mono">{entry.id}</span>
                </span>
              </span>
            </TreeCell>
            <span className="hidden w-[104px] shrink-0 items-center font-mono text-meta text-text-muted md:flex">
              {entry.id}
            </span>
            <span className="hidden w-[84px] shrink-0 items-center justify-end text-meta text-text-muted md:flex">
              {updatedLabel(entry.updatedAt, now, locale, m).text}
            </span>
          </div>
        );
      })}
    </div>
  );
}
