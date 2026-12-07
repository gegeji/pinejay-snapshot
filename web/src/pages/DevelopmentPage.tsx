import { MarkdownText } from '../components/ui/MarkdownText';
import { BackLink } from '../components/ui/BackLink';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { TextLink, textLinkClass } from '../components/ui/TextLink';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';

import { Drawer } from '../components/ui/Drawer';
import { Dialog, DialogActions, DialogDescription, DialogTitle } from '../components/ui/Dialog';
import { FilterSelect } from '../components/ui/FilterSelect';
import { CheckboxMenu } from '../components/ui/Menu';
import { PageBody, PageHeader, PageScaffold, useIsNarrow } from '../components/ui/PageScaffold';
import { OfficeView } from './development/OfficeView';
import { Pill } from '../components/ui/Pill';
import { Segment } from '../components/ui/Segment';
import { StatusDot, type StatusTone } from '../components/ui/StatusDot';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../components/ui/TabCount';
import { StateChange, Timeline } from '../components/ui/Timeline';
import { SearchField, TextArea } from '../components/ui/TextField';
import { Button, buttonClass } from '../components/ui/Button';
import { useFetchJson } from '../hooks/useFetchJson';
import { WEBSITE_SESSION_PROVIDERS } from '../hooks/useSession';
import { useOptionalSessionContext } from '../lib/session-context';
import { apiFetch } from '../lib/apiFetch';
import { ApiError } from '../lib/apiError';
import {
  parseProductFailure,
  productFailure,
  type EmptyProductErrorCode,
} from '../../../src/shared/i18n/product-errors';
import { cn } from '../lib/cn';
import { formatClockTime, formatShortDateTime, parseRuntimeTimestamp } from '../lib/format';
import { useLocale, useMessage } from '../i18n';
import { formatNumber } from '../../../src/shared/i18n/format';
import { message, type MessageRef, type SupportedLocale } from '../../../src/shared/i18n/messages';
import type {
  AcceptanceCondition,
  ConditionCheck,
  ConditionState,
  ItemKind,
  ItemScope,
  ItemStatus,
  PauseKind,
  WithdrawalKind,
  WorkExecution,
  WorkItem,
  WorkItemDetail,
  WorkItemListEntry,
} from '../../../src/extensions/development/types';
import { itemStatuses } from '../../../src/extensions/development/types';
import type { GroupedView } from '../../../src/extensions/development/groups';
import { openStages, stageFlags, statusStage, type PlannedStage } from '../../../src/extensions/development/stages';
import { GroupsView, filterGrouped } from './development/GroupsView';
import { AddChildButton, ChildrenSection, CloseMainlineButton, ParentFact } from './development/ItemTree';
import { TreeCardList, TreeTableBody, buildListRows, useDescendants } from './development/TreeList';
import { useFolds, useForest } from './development/tree/TreeCell';
import {
  CopyIdButton,
  DEVELOPMENT_ROUTE,
  FLAG_LABELS,
  ItemStageDot,
  KIND_LABELS,
  STAGE_LABELS,
  detailPath,
  stageOfStatus,
  stageTone,
  timeOf,
  updatedLabel,
  verdictLabel,
} from './development/shared';

type Translate = (reference: MessageRef) => string;

function developmentReadError(error: unknown, fallback: EmptyProductErrorCode): MessageRef {
  if (error instanceof ApiError && !['http_error', 'internal_error', 'request_failed'].includes(error.failure.code))
    return error.failure.message;
  return productFailure(fallback, {}).message;
}

const OPEN_TABS = openStages;
const CLOSED_TABS = ['done', 'withdrawn'] as const satisfies readonly PlannedStage[];
type Tab = (typeof OPEN_TABS)[number] | (typeof CLOSED_TABS)[number];
const TABS: readonly Tab[] = [...OPEN_TABS, ...CLOSED_TABS];
const FLAGS = stageFlags;
const TERMINAL: ItemStatus[] = ['done', 'withdrawn', 'absorbed'];
const PAGE_SIZE = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function shownListLimit(state: unknown): number {
  const saved = isRecord(state) ? state.listLimit : undefined;
  return typeof saved === 'number' && Number.isInteger(saved) && saved > PAGE_SIZE ? saved : PAGE_SIZE;
}

const LEGACY_STATUS_LABELS: Record<string, MessageRef> = {
  observing: message('development.status.legacyObserving', {}),
  'observation-expired': message('development.status.legacyObservationExpired', {}),
  blocked: message('development.status.legacyBlocked', {}),
};
const KNOWN_STATUSES = new Set<string>(itemStatuses);
function rewritten(item: Pick<WorkItem, 'revisionRewrites'>, sha: string | null): string | null {
  let current = sha;
  for (const rewrite of item.revisionRewrites ?? []) if (rewrite.from === current) current = rewrite.to;
  return current;
}
function historyStatusLabel(status: string, m: Translate): string {
  if (KNOWN_STATUSES.has(status)) return m(STAGE_LABELS[stageOfStatus(status as ItemStatus)]);
  const legacy = LEGACY_STATUS_LABELS[status];
  return legacy ? m(legacy) : status;
}
const BADGE_LABELS: Record<ConditionCheck, MessageRef> = {
  code: message('development.condition.badge.code', {}),
  production: message('development.condition.badge.production', {}),
  user: message('development.condition.badge.user', {}),
};
const CONDITION_STATE_LABELS: Record<ConditionState, MessageRef> = {
  open: message('development.condition.state.open', {}),
  met: message('development.condition.state.met', {}),
  transferred: message('development.condition.state.transferred', {}),
  waived: message('development.condition.state.waived', {}),
};
const PAUSE_LABELS: Record<PauseKind, MessageRef> = {
  'waiting-user': message('development.pause.kind.waitingUser', {}),
  'waiting-external': message('development.pause.kind.waitingExternal', {}),
  'waiting-item': message('development.pause.kind.waitingItem', {}),
};
const WITHDRAWAL_LABELS: Record<WithdrawalKind, MessageRef> = {
  obsolete: message('development.withdrawal.obsolete', {}),
  mistaken: message('development.withdrawal.mistaken', {}),
  abandoned: message('development.withdrawal.abandoned', {}),
  duplicate: message('development.withdrawal.duplicate', {}),
};
const KINDS: ItemKind[] = ['feature', 'bug', 'debt', 'test-failure', 'mainline'];
const SCOPE_LABELS: Record<ItemScope, MessageRef> = {
  system: message('development.scope.system', {}),
  module: message('development.scope.module', {}),
};

const handbookPath = (slug: string) => `/docs/system/${encodeURIComponent(slug)}`;
const shortRevision = (revision: string) => revision.slice(0, 7);

function isLocalDocumentation(source: string): boolean {
  const file = source.split('#', 1)[0];
  return /^(docs|coordination)\/.+\.md$/.test(file) && !file.split('/').includes('..') && !file.includes('\\');
}

class RegistryReadPending extends Error {}

function useRegistryRead<T>(url: string | null) {
  const result = useFetchJson<T>(url, {
    select: (json, res) => {
      if (res.status === 202) throw new RegistryReadPending();
      return json as T;
    },
  });
  const pending = result.error instanceof RegistryReadPending;
  const { refresh } = result;
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => void refresh(), 2_000);
    return () => clearTimeout(timer);
  }, [pending, refresh, result.refreshing]);
  return pending ? { ...result, error: null, loading: true } : result;
}

export default function DevelopmentPage() {
  const m = useMessage();
  const locale = useLocale();
  const result = useRegistryRead<WorkItemListEntry[]>('/api/runtime-board/development');
  const [params, setParams] = useSearchParams();
  const view =
    params.get('view') === 'office'
      ? 'office'
      : params.get('view') === 'list' || params.get('kind') === 'mainline'
        ? 'list'
        : 'groups';
  const grouped = useRegistryRead<GroupedView>(view === 'groups' ? '/api/runtime-board/development/groups' : null);
  const requestedTab = params.get('status');
  const tab: Tab = TABS.find((entry) => entry === requestedTab) ?? 'todo';
  const kind = params.get('kind') ?? '';
  const search = params.get('q') ?? '';
  const flagParam = params.get('flag') ?? '';
  const flags = useMemo(() => FLAGS.filter((flag) => flagParam.split(',').includes(flag)), [flagParam]);
  const location = useLocation();
  const navigate = useNavigate();
  const [limit, setLimit] = useState(() => shownListLimit(location.state));
  const [deskListOpen, setDeskListOpen] = useState(false);
  const session = useOptionalSessionContext();
  const canArrangeDesks = !!session?.authenticated && WEBSITE_SESSION_PROVIDERS.includes(session.provider ?? '');
  const filterKey = `${tab}|${kind}|${search}|${flagParam}`;
  const shownFilter = useRef(filterKey);
  useEffect(() => {
    if (shownFilter.current === filterKey) return;
    shownFilter.current = filterKey;
    setLimit(PAGE_SIZE);
  }, [filterKey]);
  const showMore = () => {
    const next = limit + PAGE_SIZE;
    setLimit(next);
    navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: { ...(isRecord(location.state) ? location.state : {}), listLimit: next } },
    );
  };

  const scoped = useMemo(() => {
    const needle = search.toLocaleLowerCase();
    return (result.data ?? [])
      .filter(
        (item) =>
          (!kind || item.kind === kind) &&
          `${item.id} ${item.title} ${item.module} ${item.impact}`.toLocaleLowerCase().includes(needle),
      )
      .sort((a, b) => timeOf(b.updatedAt) - timeOf(a.updatedAt));
  }, [result.data, kind, search]);
  const flagged = flags.length ? scoped.filter((item) => item.flags?.some((flag) => flags.includes(flag))) : scoped;
  const stageCounts = useMemo(() => {
    const counts = new Map<PlannedStage, number>();
    for (const item of flagged) counts.set(item.stage, (counts.get(item.stage) ?? 0) + 1);
    return counts;
  }, [flagged]);
  const rows = flagged.filter((item) => item.stage === tab);
  const inTab = scoped.filter((item) => item.stage === tab);
  const now = new Date();

  function change(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'view' && value === '' && next.get('kind') === 'mainline') next.delete('kind');
    if (key === 'view') {
      next.delete('group');
      next.delete('module');
    }
    setParams(next, { replace: true });
  }
  const tabLabel = (entry: Tab) => m(STAGE_LABELS[entry]);
  const tabButton = (entry: Tab) => {
    const count = stageCounts.get(entry) ?? 0;
    const selected = entry === tab;
    return (
      <button
        key={entry}
        type="button"
        role="tab"
        aria-selected={selected}
        data-stage-tab={entry}
        onClick={() => change('status', entry === 'todo' ? '' : entry)}
        className={cn(TAB_WITH_COUNT, tabClass(selected))}
      >
        <span>{tabLabel(entry)}</span>
        <TabCount className={cn(selected && 'text-text-secondary')}>{formatNumber(count, locale)}</TabCount>
      </button>
    );
  };
  const all = result.data ?? [];
  const forest = useForest(all);
  const descendants = useDescendants(forest);
  const folds = useFolds();
  const narrow = useIsNarrow();
  const tree = buildListRows(rows, forest, folds.isOpen, limit, {
    closedTab: (CLOSED_TABS as readonly string[]).includes(tab),
  });
  const remaining = rows.length - tree.shown;
  const paneOpen = view === 'groups' && (params.has('group') || params.has('module'));

  return (
    <PageScaffold data-page="development" className="h-full">
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        <PageHeader
          className={cn(paneOpen && 'max-md:hidden')}
          title={m(message('development.title', {}))}
          actions={
            <div className="flex items-center gap-[8px]">
              {view === 'office' && canArrangeDesks ? (
                <Button size="sm" onClick={() => setDeskListOpen(true)} data-desk-list-open>
                  {m(message('development.desks.open', {}))}
                </Button>
              ) : null}
              <div role="group" aria-label={m(message('development.view.aria', {}))}>
                <Segment
                  size="compact"
                  value={view}
                  onChange={(next) => change('view', next === 'groups' ? '' : next)}
                  options={[
                    { value: 'groups', label: m(message('development.view.groups', {})) },
                    { value: 'list', label: m(message('development.view.list', {})) },
                    { value: 'office', label: m(message('development.view.office', {})) },
                  ]}
                />
              </div>
            </div>
          }
        >
          {view === 'office' ? null : (
            <div className="flex flex-wrap items-center gap-[8px]">
              <SearchField
                aria-label={m(message('development.searchAria', {}))}
                placeholder={m(message('development.searchPlaceholder', {}))}
                value={search}
                onChange={(event) => change('q', event.target.value)}
                wrapperClassName="w-[300px] max-md:min-w-0 max-md:flex-1"
              />
              <FilterSelect
                label={m(message('development.kindLabel', {}))}
                value={kind}
                onChange={(value) => change('kind', value)}
                options={[
                  { value: '', label: m(message('development.kindAll', {})) },
                  ...KINDS.map((value) => ({ value, label: m(KIND_LABELS[value]) })),
                ]}
              />
              {view === 'groups' && grouped.data ? (
                <span className="text-meta text-text-muted md:ml-auto">
                  {m(message('development.groups.summary', { count: filterGrouped(grouped.data, kind, search).total }))}
                </span>
              ) : null}
              {view === 'list' ? (
                <div className="flex min-w-0 items-center gap-[8px] max-md:w-full md:contents">
                  <CheckboxMenu
                    label={m(message('development.flagLabel', {}))}
                    noneLabel={m(message('development.flagAll', {}))}
                    separator={m(message('development.flagSeparator', {}))}
                    value={flags}
                    onChange={(next) => change('flag', next.join(','))}
                    className="max-w-full"
                    options={FLAGS.map((flag) => ({
                      value: flag,
                      label: m(FLAG_LABELS[flag]),
                      count: formatNumber(inTab.filter((item) => item.flags?.includes(flag)).length, locale),
                      danger: flag === 'merged-unverified',
                    }))}
                  />
                </div>
              ) : null}
            </div>
          )}
        </PageHeader>
        <PageBody className={cn('flex flex-col gap-[16px]', undefined)}>
          {view === 'office' ? (
            <OfficeView
              items={result.data ?? []}
              refreshItems={() => void result.refresh()}
              deskListOpen={deskListOpen}
              onCloseDeskList={() => setDeskListOpen(false)}
            />
          ) : null}
          {view === 'groups' ? (
            <GroupsView kind={kind} search={search} items={result.data ?? []} now={now} grouped={grouped} />
          ) : null}

          {view === 'list' ? (
            <>
              <div
                role="tablist"
                aria-label={m(message('development.tablistAria', {}))}
                className="flex shrink-0 gap-x-[20px] overflow-x-auto"
              >
                {OPEN_TABS.map(tabButton)}
                <span aria-hidden className="h-[16px] w-px shrink-0 self-center bg-border-strong" />
                {CLOSED_TABS.map(tabButton)}
              </div>

              {result.error ? (
                <p className="text-row text-danger-text">
                  {m(developmentReadError(result.error, 'development_list_read_failed'))}
                </p>
              ) : null}
              {result.loading && !result.data ? (
                <p className="py-6 text-row text-text-muted">{m(message('development.loading', {}))}</p>
              ) : null}
              {result.data && !rows.length ? (
                <p className="py-6 text-row text-text-muted">
                  {result.data.length ? m(message('development.noMatch', {})) : m(message('development.empty', {}))}
                </p>
              ) : null}

              {rows.length && !narrow ? (
                <div className="shrink-0 overflow-x-auto rounded-md bg-surface shadow-[inset_0_0_0_1px_var(--border-strong)]">
                  <table className="w-full min-w-[840px] table-fixed border-collapse text-left" data-development-table>
                    <thead className="text-caption text-text-muted">
                      <tr>
                        <th className="w-[136px] py-[8px] pl-[16px] pr-[8px] font-normal">
                          {m(message('development.column.id', {}))}
                        </th>
                        <th className="w-[80px] px-[8px] py-[8px] font-normal">
                          {m(message('development.column.kind', {}))}
                        </th>
                        <th className="px-[8px] py-[8px] font-normal">{m(message('development.column.item', {}))}</th>
                        <th className="w-[112px] px-[8px] py-[8px] font-normal">
                          {m(message('development.column.status', {}))}
                        </th>
                        <th className="w-[156px] px-[8px] py-[8px] font-normal">
                          {m(message('development.column.module', {}))}
                        </th>
                        <th className="w-[108px] py-[8px] pl-[8px] pr-[16px] text-right font-normal">
                          {m(message('development.column.updated', {}))}
                        </th>
                      </tr>
                    </thead>
                    <TreeTableBody rows={tree.rows} now={now} descendants={descendants} onToggle={folds.toggle} />
                  </table>
                </div>
              ) : null}
              {rows.length && narrow ? (
                <div className="shrink-0 overflow-hidden rounded-md bg-surface shadow-[inset_0_0_0_1px_var(--border-strong)]">
                  <TreeCardList rows={tree.rows} descendants={descendants} onToggle={folds.toggle} />
                </div>
              ) : null}

              {remaining > 0 ? (
                <div className="flex justify-end">
                  <TextLink intent="action" onClick={showMore}>
                    {m(
                      message('development.showMore', {
                        count: remaining,
                        scope: tabLabel(tab).toLocaleLowerCase(locale),
                      }),
                    )}
                  </TextLink>
                </div>
              ) : null}
            </>
          ) : null}
        </PageBody>
      </main>
    </PageScaffold>
  );
}

function SectionTitle({ title, count }: { title: string; count?: number }) {
  const locale = useLocale();
  return (
    <h2 className="flex items-baseline gap-[6px] text-row font-semibold text-text">
      {title}
      {count ? <TabCount>{formatNumber(count, locale)}</TabCount> : null}
    </h2>
  );
}

function Card({
  children,
  className,
  ...rest
}: { children: ReactNode; className?: string } & { 'data-layer-group'?: string }) {
  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-md bg-surface shadow-[inset_0_0_0_1px_var(--border)]',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

function Fact({ label, children, mono, grow }: { label: string; children: ReactNode; mono?: boolean; grow?: boolean }) {
  return (
    <div className={cn('flex flex-col gap-[2px]', grow && 'min-w-0 flex-1 basis-[240px] max-md:col-span-2')}>
      <span className="text-caption text-text-muted">{label}</span>
      <span className={cn('break-words text-row text-text', mono && 'font-mono text-meta')}>{children}</span>
    </div>
  );
}

function executionStatusParts(execution: WorkExecution, m: Translate): string[] {
  const status =
    execution.status === 'running'
      ? m(message('development.execution.running', {}))
      : execution.status === 'blocked'
        ? m(message('development.execution.blocked', {}))
        : execution.status === 'expired'
          ? m(message('development.execution.expired', {}))
          : m(message('development.execution.completed', {}));
  return [
    status,
    execution.late ? m(message('development.execution.late', {})) : null,
    execution.retraction ? m(message('development.execution.retracted', {})) : null,
  ].filter((part): part is string => Boolean(part));
}

function periodLabel(execution: WorkExecution, locale: SupportedLocale, m: ReturnType<typeof useMessage>): string {
  const start = formatShortDateTime(execution.startedAt, locale);
  if (!execution.finishedAt) return start;
  const startDate = parseRuntimeTimestamp(execution.startedAt);
  const endDate = parseRuntimeTimestamp(execution.finishedAt);
  const sameDay = startDate && endDate && startDate.toDateString() === endDate.toDateString();
  const end = sameDay ? formatClockTime(execution.finishedAt) : formatShortDateTime(execution.finishedAt, locale);
  return m(message('development.periodRange', { start, end }));
}

function ExecutionTable({
  executions,
  selectedId,
  onSelect,
}: {
  executions: WorkExecution[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  return (
    <div className="overflow-x-auto rounded-md border border-border bg-surface">
      <table className="w-full min-w-[1000px] table-fixed border-collapse text-left" data-execution-table>
        <thead className="border-b border-border bg-inset text-[12px] leading-[16px] text-text-muted">
          <tr>
            <th className="w-[96px] py-2 pl-4 pr-2 font-medium">{m(message('development.column.role', {}))}</th>
            <th className="w-[156px] px-2 py-2 font-medium">{m(message('development.column.agent', {}))}</th>
            <th className="w-[96px] px-2 py-2 font-medium">{m(message('development.column.status', {}))}</th>
            <th className="w-[96px] px-2 py-2 font-medium">{m(message('development.column.verdict', {}))}</th>
            <th className="px-2 py-2 font-medium">{m(message('development.column.summary', {}))}</th>
            <th className="w-[88px] px-2 py-2 font-medium">{m(message('development.column.checkedRevision', {}))}</th>
            <th className="w-[212px] whitespace-nowrap py-2 pl-2 pr-4 text-right font-medium">
              {m(message('development.column.period', {}))}
            </th>
          </tr>
        </thead>
        <tbody>
          {executions.map((execution) => {
            const report = execution.report;
            const selected = execution.id === selectedId;
            return (
              <tr
                key={execution.id}
                data-execution-id={execution.id}
                data-selected={selected ? 'true' : undefined}
                className={cn('border-t border-border first:border-t-0', selected && 'bg-item-current')}
              >
                <td className="py-[10px] pl-4 pr-2 text-[13px] leading-[18px] text-text">
                  {execution.role === 'implementation'
                    ? m(message('development.role.implementation', {}))
                    : m(message('development.role.verification', {}))}
                </td>
                <td className="break-words px-2 font-mono text-[12px] leading-[16px] text-text-secondary">
                  {execution.agent}
                </td>
                <td
                  className={cn(
                    'px-2 text-[13px] leading-[18px]',
                    execution.status === 'blocked' || execution.status === 'expired' || execution.retraction
                      ? 'text-danger-text'
                      : 'text-text-secondary',
                  )}
                >
                  <span className="flex flex-wrap gap-x-3">
                    {executionStatusParts(execution, m).map((part) => (
                      <span key={part}>{part}</span>
                    ))}
                  </span>
                </td>
                <td className="px-2 text-[13px] leading-[18px]">
                  {report?.verdict === 'pass' ? (
                    <StatusDot tone="positive" className="text-[13px]">
                      {m(message('development.verdict.pass', {}))}
                    </StatusDot>
                  ) : report?.verdict === 'fail' ? (
                    <StatusDot tone="danger" className="text-[13px]">
                      {m(message('development.verdict.fail', {}))}
                    </StatusDot>
                  ) : null}
                </td>
                <td className="min-w-0 px-2">
                  {!report ? (
                    <span className="text-[13px] leading-[18px] text-text-muted">
                      {m(message('development.noReport', {}))}
                    </span>
                  ) : selected ? (
                    <span className="line-clamp-1 text-[13px] leading-[18px] text-text">{report.summary}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSelect(execution.id)}
                      className={textLinkClass('action', 'line-clamp-1 text-left text-[13px] leading-[18px]')}
                    >
                      {report.summary}
                    </button>
                  )}
                </td>
                <td className="px-2">
                  {report?.revision ? (
                    <span className="font-mono text-[12px] leading-[16px] text-text-secondary">
                      {shortRevision(report.revision)}
                    </span>
                  ) : (
                    <span className="text-[13px] leading-[18px] text-text-muted">
                      {m(message('development.none', {}))}
                    </span>
                  )}
                </td>
                <td className="whitespace-nowrap py-[10px] pl-2 pr-4 text-right font-mono text-[12px] leading-[16px] text-text-muted">
                  {periodLabel(execution, locale, m)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ReportLines({ title, values, mono }: { title: string; values: string[]; mono?: boolean }) {
  if (!values.length) return null;
  return (
    <section className="flex flex-col gap-[6px] border-t border-border px-4 py-3">
      <h3 className="text-[12px] font-normal leading-[16px] text-text-muted">{title}</h3>
      {values.map((value, index) => (
        <p
          key={index}
          className={cn(
            'whitespace-pre-wrap break-words leading-[18px] text-text-secondary',
            mono ? 'font-mono text-[12px]' : 'text-[13px]',
          )}
        >
          {value}
        </p>
      ))}
    </section>
  );
}

function InlineFact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className="flex items-baseline gap-[6px]">
      <span className="text-[11px] leading-[14px] text-text-muted">{label}</span>
      <div className={cn('break-words text-[12px] leading-[16px] text-text-secondary', className)}>{children}</div>
    </div>
  );
}

function ReportCard({ execution }: { execution: WorkExecution }) {
  const m = useMessage();
  const locale = useLocale();
  const report = execution.report!;
  const usage = report.usage;
  const notRecorded = m(message('development.notRecorded', {}));
  const quantity = (value: number | null) => (value == null ? notRecorded : formatNumber(value, locale));
  const tokenUsage =
    usage.inputTokens == null && usage.cachedTokens == null && usage.outputTokens == null
      ? notRecorded
      : m(
          message('development.report.tokenDetail', {
            input: quantity(usage.inputTokens),
            cached: quantity(usage.cachedTokens),
            output: quantity(usage.outputTokens),
          }),
        );
  const verdict =
    report.verdict === 'pass'
      ? m(message('development.verdict.pass', {}))
      : report.verdict === 'fail'
        ? m(message('development.verdict.fail', {}))
        : null;
  const meta = [
    formatShortDateTime(execution.startedAt, locale),
    ...executionStatusParts(execution, m),
    verdict,
  ].filter(Boolean);
  return (
    <Card>
      <header
        className="flex flex-wrap items-baseline justify-between gap-3 border-b border-border px-4 py-3"
        data-report-for={execution.id}
      >
        <h3 className="text-[15px] font-semibold leading-[18px] text-text">
          {execution.role === 'implementation'
            ? m(message('development.report.implementationTitle', { agent: execution.agent }))
            : m(message('development.report.verificationTitle', { agent: execution.agent }))}
        </h3>
        <span className="flex flex-wrap gap-x-3 font-mono text-[12px] leading-[16px] text-text-muted">
          {meta.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </span>
      </header>
      <MarkdownText className="px-4 py-3">{report.summary}</MarkdownText>
      <ReportLines
        title={m(message('development.report.acceptanceEvidence', {}))}
        values={report.acceptanceEvidence ?? []}
      />
      <ReportLines title={m(message('development.report.changes', {}))} values={report.changes} />
      <ReportLines title={m(message('development.report.evidence', {}))} values={report.evidence} mono />
      <ReportLines title={m(message('development.report.remaining', {}))} values={report.remaining} />
      <footer className="flex flex-wrap items-center gap-x-8 gap-y-2 border-t border-border bg-inset px-4 py-[10px]">
        <InlineFact label={m(message('development.report.remaining', {}))}>
          {report.remaining.length ? formatNumber(report.remaining.length, locale) : m(message('development.none', {}))}
        </InlineFact>
        <InlineFact
          label={m(message('development.column.checkedRevision', {}))}
          className={report.revision ? 'font-mono' : undefined}
        >
          {report.revision ? shortRevision(report.revision) : notRecorded}
        </InlineFact>
        <InlineFact label={m(message('development.report.tokenUsage', {}))}>{tokenUsage}</InlineFact>
        <InlineFact
          label={m(message('development.report.archive', {}))}
          className={execution.archive.status === 'pending' ? 'text-accent-text' : undefined}
        >
          {execution.archive.status === 'synced'
            ? m(message('development.report.archiveSynced', {}))
            : m(message('development.report.archivePending', {}))}
          {execution.archive.error ? (
            <div className="ml-2 text-text-muted">
              {m(
                (
                  parseProductFailure(execution.archive.failure) ??
                  productFailure('development_report_archive_failed', {})
                ).message,
              )}
              {!parseProductFailure(execution.archive.failure) ? (
                <details className="mt-1">
                  <summary>{m(message('development.report.archiveDiagnostic', {}))}</summary>
                  <pre className="whitespace-pre-wrap break-words">{execution.archive.error}</pre>
                </details>
              ) : null}
            </div>
          ) : null}
        </InlineFact>
      </footer>
    </Card>
  );
}

function SourceDrawer({
  itemId,
  source,
  index,
  onClose,
}: {
  itemId: string;
  source: string | null;
  index: number | null;
  onClose: () => void;
}) {
  const m = useMessage();
  const result = useFetchJson<{
    markdown?: string;
    resolver?: string;
    error?: string;
    errorCode?: unknown;
    errorMessage?: unknown;
  }>(index === null ? null : `/api/runtime-board/development/${encodeURIComponent(itemId)}/sources/${index}`, {
    checkHttp: false,
    reset: true,
  });
  const designDocument = (source?.startsWith('docs/design/') || source?.startsWith('docs/proposals/')) ?? false;
  return (
    <Drawer
      open={index !== null}
      onClose={onClose}
      width={520}
      title={source ?? ''}
      ariaLabel={source ?? undefined}
      titleAdornment={
        <Pill className="shrink-0">
          {designDocument
            ? m(message('development.drawer.designDocument', {}))
            : m(message('development.drawer.document', {}))}
        </Pill>
      }
      titleClassName="font-mono text-[12px] font-normal leading-4 text-text"
      footer={m(message('development.drawer.hint', {}))}
    >
      <div data-source-drawer className="flex flex-col gap-[10px]">
        <p className="text-meta text-text-muted">{m(message('development.drawer.body', {}))}</p>
        {result.loading ? (
          <p className="text-row text-text-muted">{m(message('development.drawer.loading', {}))}</p>
        ) : null}
        {result.error ? (
          <p className="text-row text-danger-text">
            {m(developmentReadError(result.error, 'development_source_read_failed'))}
          </p>
        ) : null}
        {result.data?.markdown != null ? (
          <MarkdownText
            className="rounded-md bg-inset px-[18px] py-[14px] shadow-[inset_0_0_0_1px_var(--border)]"
            outline
          >
            {result.data.markdown}
          </MarkdownText>
        ) : null}
        {result.data?.error ? (
          <p className="text-row text-text-secondary">
            {m(
              (
                parseProductFailure({ code: result.data.errorCode, message: result.data.errorMessage }) ??
                productFailure('development_source_read_failed', {})
              ).message,
            )}{' '}
            {result.data.resolver ? <code className="font-mono text-text">{result.data.resolver}</code> : null}
          </p>
        ) : null}
      </div>
    </Drawer>
  );
}

function conditionTone(state: ConditionState, check: ConditionCheck): StatusTone {
  if (state === 'met') return 'positive';
  if (state === 'transferred') return 'info';
  if (state === 'open' && check === 'production') return 'warning';
  return 'idle';
}

function ConditionList({ item, onChanged }: { item: WorkItem; onChanged: () => Promise<void> }) {
  const m = useMessage();
  const locale = useLocale();
  const session = useOptionalSessionContext();
  const canDecide = !!session?.authenticated && WEBSITE_SESSION_PROVIDERS.includes(session.provider ?? '');
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [waiveTarget, setWaiveTarget] = useState<AcceptanceCondition | null>(null);
  const [reason, setReason] = useState('');
  const open = !TERMINAL.includes(item.status);

  async function act(condition: AcceptanceCondition, action: 'confirm' | 'waive') {
    if (inFlight.current || !canDecide) return;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await apiFetch(
        `/api/runtime-board/development/${encodeURIComponent(item.id)}/conditions/${encodeURIComponent(condition.id)}/${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(action === 'waive' ? { reason } : {}),
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { detail?: string; error?: string };
        setFailure(
          response.status === 401 || response.status === 403
            ? m(message('development.condition.login', {}))
            : m(
                message('development.condition.failed', {
                  error: body.detail ?? body.error ?? String(response.status),
                }),
              ),
        );
        return;
      }
      setWaiveTarget(null);
      setReason('');
      await onChanged();
    } catch (error) {
      setFailure(m(message('development.condition.failed', { error: String(error) })));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const groups = [
    {
      id: 'user',
      title: m(message('development.condition.group.user', {})),
      entries: item.acceptance.filter((condition) => condition.check === 'user'),
    },
    {
      id: 'agent',
      title: m(message('development.condition.group.agent', {})),
      entries: item.acceptance.filter((condition) => condition.check !== 'user'),
    },
  ].filter((group) => group.entries.length);

  return (
    <section className="flex flex-col gap-2" data-conditions>
      <SectionTitle title={m(message('development.acceptance', {}))} count={item.acceptance.length} />
      <Card>
        {groups.map((group) => (
          <div
            key={group.id}
            data-condition-group={group.id}
            className="border-t border-border py-[4px] first:border-t-0"
          >
            {groups.length > 1 ? (
              <div className="px-[16px] pb-[2px] pt-[6px] text-meta text-text-muted">{group.title}</div>
            ) : null}
            {group.entries.map((condition) => {
              const index = item.acceptance.indexOf(condition);
              const due =
                !condition.notBefore || (parseRuntimeTimestamp(condition.notBefore)?.getTime() ?? 0) <= Date.now();
              const target = item.verificationRevision ?? item.revision;
              const stale =
                condition.check === 'code' &&
                condition.state === 'met' &&
                !!target &&
                rewritten(item, condition.evidence?.revision ?? null) !== target &&
                !TERMINAL.includes(item.status);
              const confirmable =
                condition.check === 'user' &&
                condition.state === 'open' &&
                (item.status === 'awaiting-integration' || item.status === 'follow-up') &&
                due;
              const needsYou = condition.check === 'user' && condition.state === 'open' && open;
              const stateLabel = stale
                ? m(message('development.condition.state.stale', {}))
                : condition.state === 'open' && condition.check === 'production'
                  ? m(message('development.condition.state.awaitingCheck', {}))
                  : m(CONDITION_STATE_LABELS[condition.state]);
              return (
                <div
                  key={condition.id}
                  data-condition={condition.id}
                  data-check={condition.check}
                  data-state={condition.state}
                  className="flex items-start gap-[10px] px-[12px] py-[8px]"
                >
                  <span className="flex w-[52px] shrink-0 pt-[1px] md:w-[64px]" data-condition-check={condition.check}>
                    <Pill>{m(BADGE_LABELS[condition.check])}</Pill>
                  </span>
                  <span className="sr-only">{formatNumber(index + 1, locale)}</span>
                  <div className="flex min-w-0 grow flex-col gap-[4px]">
                    <div className="flex flex-wrap items-start gap-x-[12px] gap-y-[4px] md:flex-nowrap">
                      <MarkdownText className="min-w-0 basis-full md:flex-1 md:basis-0">{condition.text}</MarkdownText>
                      {needsYou ? (
                        <span className="flex shrink-0 gap-[12px]" data-condition-actions>
                          {confirmable ? (
                            <TextLink
                              intent="action"
                              disabled={busy || !canDecide}
                              onClick={() => void act(condition, 'confirm')}
                            >
                              {m(message('development.condition.confirm', {}))}
                            </TextLink>
                          ) : null}
                          <TextLink
                            intent="secondary"
                            disabled={busy || !canDecide}
                            onClick={() => setWaiveTarget(condition)}
                          >
                            {m(message('development.condition.waive', {}))}
                          </TextLink>
                        </span>
                      ) : (
                        <span className="flex shrink-0 items-center gap-[12px]">
                          <StatusDot
                            tone={stale ? 'warning' : conditionTone(condition.state, condition.check)}
                            data-condition-state={condition.state}
                            className="text-meta"
                          >
                            {stateLabel}
                          </StatusDot>
                          {open && condition.state === 'open' ? (
                            <span data-condition-actions>
                              <TextLink
                                intent="secondary"
                                disabled={busy || !canDecide}
                                onClick={() => setWaiveTarget(condition)}
                              >
                                {m(message('development.condition.waive', {}))}
                              </TextLink>
                            </span>
                          ) : null}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-[16px] gap-y-[2px] text-meta text-text-muted empty:hidden">
                      {condition.notBefore ? (
                        <span>
                          {m(
                            message('development.condition.notBefore', {
                              time: formatShortDateTime(condition.notBefore, locale),
                            }),
                          )}
                        </span>
                      ) : null}
                      {condition.via ? (
                        <span className="break-all font-mono">
                          {m(message('development.condition.via', { via: condition.via }))}
                        </span>
                      ) : null}
                      {condition.transferredFrom ? (
                        <TextLink intent="inline" to={detailPath(condition.transferredFrom.item)}>
                          {m(
                            message('development.condition.transferredFrom', { item: condition.transferredFrom.item }),
                          )}
                        </TextLink>
                      ) : null}
                      {condition.transferredTo ? (
                        <TextLink intent="inline" to={detailPath(condition.transferredTo.item)}>
                          {m(message('development.condition.transferredTo', { item: condition.transferredTo.item }))}
                        </TextLink>
                      ) : null}
                      {condition.waiver ? (
                        <span>
                          {m(
                            message('development.condition.waived', {
                              by: condition.waiver.by,
                              reason: condition.waiver.reason,
                            }),
                          )}
                        </span>
                      ) : null}
                      {condition.waiver?.authorizedBy ? (
                        <span>
                          {m(
                            message('development.condition.delegated', {
                              by: condition.waiver.by,
                              words: condition.waiver.authorizedBy,
                            }),
                          )}
                        </span>
                      ) : null}
                    </div>
                    {condition.evidence ? (
                      <div className="flex flex-col gap-1">
                        <p className="whitespace-pre-wrap break-words text-row text-text-secondary">
                          {condition.evidence.text}
                        </p>
                        <span className="flex flex-wrap gap-x-3 font-mono text-meta text-text-muted">
                          <span>
                            {m(
                              message('development.condition.evidence', {
                                by: condition.evidence.by,
                                time: formatShortDateTime(condition.evidence.at, locale),
                              }),
                            )}
                          </span>
                          {condition.evidence.revision ? (
                            <span>{shortRevision(condition.evidence.revision)}</span>
                          ) : null}
                          {condition.evidence.origin?.channel === 'delegated' ? (
                            <span>
                              {m(
                                message('development.condition.delegated', {
                                  by: condition.evidence.origin.by,
                                  words: condition.evidence.origin.authorizedBy,
                                }),
                              )}
                            </span>
                          ) : null}
                          {condition.evidence.carriedFrom ? (
                            <span>
                              {m(
                                message('development.condition.carriedFrom', {
                                  revision: shortRevision(condition.evidence.carriedFrom),
                                }),
                              )}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </Card>
      {failure && !waiveTarget ? (
        <p role="alert" className="text-row text-danger-text">
          {failure}
        </p>
      ) : null}
      <Dialog open={!!waiveTarget} onClose={() => setWaiveTarget(null)} dismissible={!busy}>
        <DialogTitle>{m(message('development.condition.waiveTitle', {}))}</DialogTitle>
        <DialogDescription>{m(message('development.condition.waiveHint', {}))}</DialogDescription>
        {waiveTarget ? <p className="text-[13px] leading-5 text-text">{waiveTarget.text}</p> : null}
        <div className="flex flex-col gap-2">
          <label className="block text-[13px] text-text-muted" htmlFor="waiver-reason">
            {m(message('development.condition.waiveReason', {}))}
          </label>
          <TextArea
            id="waiver-reason"
            maxLength={4000}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
        </div>
        {failure ? (
          <p role="alert" className="text-danger-text">
            {failure}
          </p>
        ) : null}
        <DialogActions>
          <button className={buttonClass({ variant: 'ghost' })} disabled={busy} onClick={() => setWaiveTarget(null)}>
            {m(message('common.cancel', {}))}
          </button>
          <button
            className={buttonClass({ variant: 'danger' })}
            disabled={busy || !canDecide || !reason.trim()}
            onClick={() => waiveTarget && void act(waiveTarget, 'waive')}
          >
            {m(message('development.condition.confirmWaive', {}))}
          </button>
        </DialogActions>
      </Dialog>
    </section>
  );
}

export function DevelopmentDetailPage() {
  const { id } = useParams();
  const m = useMessage();
  const locale = useLocale();
  const result = useFetchJson<WorkItemDetail>(id ? `/api/runtime-board/development/${encodeURIComponent(id)}` : null);
  const everything = useRegistryRead<WorkItemListEntry[]>('/api/runtime-board/development');
  const known = useMemo(
    () => new Map((Array.isArray(everything.data) ? everything.data : []).map((entry) => [entry.id, entry])),
    [everything.data],
  );
  const [openSource, setOpenSource] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const item = result.data?.item;
  const executions = useMemo(
    () => [...(result.data?.executions ?? [])].sort((a, b) => timeOf(b.startedAt) - timeOf(a.startedAt)),
    [result.data],
  );
  const history = useMemo(
    () => [...(result.data?.history ?? [])].sort((a, b) => timeOf(a.at) - timeOf(b.at)),
    [result.data],
  );
  const selected =
    executions.find((execution) => execution.id === selectedId && execution.report) ??
    executions.find((execution) => execution.report) ??
    null;
  const none = <span className="text-text-muted">{m(message('development.none', {}))}</span>;
  const notRecorded = <span className="text-text-muted">{m(message('development.notRecorded', {}))}</span>;

  const explanation = item
    ? (
        [
          [m(message('development.purpose', {})), item.purpose, false],
          [m(message('development.impact', {})), item.impact, false],
          [m(message('development.description', {})), item.description, true],
          [m(message('development.reason', {})), item.reason ?? '', false],
        ] as const
      ).filter(([, value]) => value)
    : [];
  const mainline = item?.mainline ? known.get(item.mainline) : undefined;
  const entries = useMemo(() => (Array.isArray(everything.data) ? everything.data : []), [everything.data]);
  const { refresh: refreshItem } = result;
  const { refresh: refreshList } = everything;
  const refreshTree = async () => {
    await Promise.all([refreshItem(), refreshList()]);
  };
  const now = new Date();

  return (
    <PageScaffold data-page="development-detail" className="h-full">
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        <PageBody className="flex flex-col gap-[16px] pt-[16px] md:pt-[20px]">
          <nav
            aria-label={m(message('development.title', {}))}
            className="flex flex-wrap items-center gap-x-[6px] gap-y-[2px]"
          >
            <BackLink to={DEVELOPMENT_ROUTE}>{m(message('development.back', {}))}</BackLink>
            {mainline ? (
              <>
                <ChevronRight size={14} aria-hidden className="shrink-0 text-text-muted" />
                <Link
                  to={`${DEVELOPMENT_ROUTE}?group=${encodeURIComponent(mainline.id)}`}
                  data-breadcrumb-mainline
                  className="inline-flex min-w-0 items-center gap-[6px] text-row text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <Pill sev="accent" className="shrink-0">
                    {mainline.rank
                      ? m(message('development.groups.rank', { rank: mainline.rank }))
                      : m(message('development.kind.mainline', {}))}
                  </Pill>
                  <span className="min-w-0 truncate">{mainline.title}</span>
                </Link>
              </>
            ) : null}
          </nav>
          {result.error ? (
            <p className="text-row text-danger-text">
              {m(developmentReadError(result.error, 'development_item_read_failed'))}
            </p>
          ) : null}
          {result.loading && !item ? (
            <p className="text-row text-text-muted">{m(message('development.loading', {}))}</p>
          ) : null}
          {item ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px]">
                <div className="flex min-w-0 flex-wrap items-center gap-x-[12px] gap-y-[4px]">
                  <Pill>{m(KIND_LABELS[item.kind])}</Pill>
                  <h1 className="min-w-0 text-h1 text-text [overflow-wrap:anywhere]">{item.title}</h1>
                  <ItemStageDot
                    stage={
                      result.data?.stage?.stage ??
                      statusStage(item.status, !!(item.verificationRevision ?? item.revision))
                    }
                    className="text-row text-text"
                  />
                </div>
                <div className="flex items-center gap-[12px] max-md:w-full max-md:flex-wrap">
                  <span className="flex items-center gap-[4px]">
                    <span className="break-all font-mono text-meta text-text-secondary">{item.id}</span>
                    <CopyIdButton id={item.id} />
                  </span>
                  {entries.some((entry) => entry.parent === item.id) ? null : (
                    <AddChildButton item={item} entries={entries} onChanged={refreshTree} />
                  )}
                  <CloseMainlineButton item={item} entries={entries} onChanged={refreshTree} />
                </div>
              </div>

              <section
                data-facts
                className="grid grid-cols-2 gap-x-[24px] gap-y-[12px] rounded-md bg-surface px-[16px] py-[12px] shadow-[inset_0_0_0_1px_var(--border)] md:flex md:flex-wrap md:items-start"
              >
                <ParentFact item={item} entries={entries} onChanged={refreshTree} />
                <Fact label={m(message('development.fact.module', {}))}>{item.module}</Fact>
                <Fact label={m(message('development.fact.moduleKey', {}))} mono>
                  {item.moduleKey ? (
                    <TextLink intent="inline" to={handbookPath(item.moduleKey)}>
                      {item.moduleKey}
                    </TextLink>
                  ) : (
                    notRecorded
                  )}
                </Fact>
                <Fact label={m(message('development.fact.scope', {}))}>
                  {item.scope ? m(SCOPE_LABELS[item.scope]) : notRecorded}
                </Fact>
                <Fact label={m(message('development.fact.priority', {}))}>
                  {item.priority > 0 ? formatNumber(item.priority, locale) : none}
                </Fact>
                <Fact label={m(message('development.fact.created', {}))}>
                  {formatShortDateTime(item.createdAt, locale)}
                </Fact>
                <Fact label={m(message('development.fact.updated', {}))}>
                  {updatedLabel(item.updatedAt, now, locale, m).text}
                </Fact>
                <Fact label={m(message('development.fact.revision', {}))} mono>
                  {item.revision ? shortRevision(item.revision) : notRecorded}
                </Fact>
                <Fact label={m(message('development.fact.integratedRevision', {}))} mono>
                  {item.integratedRevision ? shortRevision(item.integratedRevision) : notRecorded}
                </Fact>
                <Fact label={m(message('development.fact.authorizedBy', {}))} grow>
                  {item.authorizedBy || none}
                </Fact>
              </section>
              <ChildrenSection item={item} entries={entries} onChanged={refreshTree} />
              {item.pause && !TERMINAL.includes(item.status) ? (
                <section
                  data-pause={item.pause.kind}
                  className="flex flex-wrap items-baseline gap-x-6 gap-y-2 rounded-md bg-danger-soft px-4 py-3 text-row"
                >
                  <span className="font-medium text-danger-text">{m(message('development.pause.title', {}))}</span>
                  <Pill sev="error">{m(PAUSE_LABELS[item.pause.kind])}</Pill>
                  <span className="min-w-0 flex-1 break-words text-text">{item.pause.reason}</span>
                  {item.pause.item ? (
                    <TextLink intent="inline" to={detailPath(item.pause.item)}>
                      {m(message('development.pause.item', { item: item.pause.item }))}
                    </TextLink>
                  ) : null}
                  <span className="flex flex-wrap gap-x-3 text-meta text-text-muted">
                    <span>
                      {m(message('development.pause.since', { time: formatShortDateTime(item.pause.since, locale) }))}
                    </span>
                    {item.pause.expectedBy ? (
                      <span>
                        {m(
                          message('development.pause.expectedBy', {
                            time: formatShortDateTime(item.pause.expectedBy, locale),
                          }),
                        )}
                      </span>
                    ) : null}
                  </span>
                </section>
              ) : null}
              {item.withdrawal || item.absorbedInto ? (
                <p className="text-row text-text-secondary" data-closure>
                  {item.absorbedInto ? (
                    <TextLink intent="inline" to={detailPath(item.absorbedInto)}>
                      {m(message('development.absorbedInto', { item: item.absorbedInto }))}
                    </TextLink>
                  ) : (
                    m(WITHDRAWAL_LABELS[item.withdrawal!.kind])
                  )}
                </p>
              ) : null}

              <div className="flex flex-col gap-[16px] lg:flex-row lg:items-start">
                <div className="flex min-w-0 flex-1 flex-col gap-[16px]">
                  {explanation.length ? (
                    <Card>
                      {explanation.map(([label, value, secondary]) => (
                        <div
                          key={label}
                          className="flex flex-col gap-[2px] border-t border-border px-[16px] py-[10px] first:border-t-0"
                        >
                          <span className="text-meta text-text-muted">{label}</span>
                          <MarkdownText className={secondary ? 'text-text-secondary' : 'text-text'}>
                            {value}
                          </MarkdownText>
                        </div>
                      ))}
                    </Card>
                  ) : null}

                  {item.sources.length ? (
                    <section className="flex flex-col gap-2">
                      <SectionTitle title={m(message('development.sources', {}))} count={item.sources.length} />
                      <Card>
                        {item.sources.map((source, index) =>
                          isLocalDocumentation(source) ? (
                            <div
                              key={index}
                              className="flex items-center gap-4 border-t border-border px-[16px] py-[10px] first:border-t-0"
                            >
                              <span className="min-w-0 flex-1 break-all font-mono text-meta text-text">{source}</span>
                              <TextLink
                                intent="action"
                                data-source-index={String(index)}
                                onClick={() => setOpenSource(index)}
                                className="shrink-0"
                              >
                                {m(message('development.readSource', {}))}
                              </TextLink>
                            </div>
                          ) : (
                            <div
                              key={index}
                              className="flex items-center gap-4 border-t border-border px-[16px] py-[10px] first:border-t-0"
                            >
                              <span className="min-w-0 flex-1 break-words text-row text-text">
                                {m(message('development.quotedSource', { source }))}
                              </span>
                              <span className="shrink-0 text-meta text-text-muted">
                                {m(message('development.notLocalSource', {}))}
                              </span>
                            </div>
                          ),
                        )}
                      </Card>
                    </section>
                  ) : null}

                  {item.acceptance.length ? <ConditionList item={item} onChanged={result.refresh} /> : null}

                  {item.testPaths.length ? (
                    <section className="flex flex-col gap-2">
                      <SectionTitle title={m(message('development.testPaths', {}))} count={item.testPaths.length} />
                      <Card>
                        {item.testPaths.map((testPath) => (
                          <p
                            key={testPath}
                            className="break-all border-t border-border px-[16px] py-[10px] font-mono text-meta text-text first:border-t-0"
                          >
                            {testPath}
                          </p>
                        ))}
                      </Card>
                    </section>
                  ) : null}
                </div>

                <div className="flex shrink-0 flex-col gap-[16px] lg:w-[380px]">
                  {history.length ? (
                    <section className="flex flex-col gap-2" data-history>
                      <SectionTitle title={m(message('development.history', {}))} count={history.length} />
                      <Timeline
                        entries={history.map((entry, index) => {
                          const to = historyStatusLabel(entry.to, m);
                          const known = KNOWN_STATUSES.has(entry.to);
                          const latest = index === history.length - 1 && item.status === entry.to;
                          return {
                            id: `${entry.at}-${index}`,
                            tone: known ? stageTone(stageOfStatus(entry.to)) : 'idle',
                            event: entry.from ? (
                              <StateChange from={historyStatusLabel(entry.from, m)} to={to} currentIsNew={latest} />
                            ) : (
                              <StateChange
                                lead={m(message('development.historyLead', {}))}
                                to={to}
                                currentIsNew={latest}
                              />
                            ),
                            detail: entry.reason ? (
                              <span className="whitespace-pre-wrap break-words">{entry.reason}</span>
                            ) : undefined,
                            time: formatShortDateTime(entry.at, locale),
                          };
                        })}
                      />
                    </section>
                  ) : null}

                  {item.review ? (
                    <section className="flex flex-col gap-2" data-review>
                      <SectionTitle title={m(message('development.review.title', {}))} />
                      <Card>
                        <div className="flex flex-col gap-[10px] px-[16px] py-[12px]">
                          <div className="grid grid-cols-2 gap-x-[16px] gap-y-[8px]">
                            <Fact label={m(message('development.review.verdict.label', {}))}>
                              <span className="font-semibold">
                                {verdictLabel(
                                  { verdict: item.review.verdict, duplicateOf: item.review.duplicateOf ?? null },
                                  m,
                                )}
                              </span>
                            </Fact>
                            <Fact label={m(message('development.review.reviewer', {}))}>
                              {item.review.reviewer.agent}
                            </Fact>
                            <Fact label={m(message('development.review.reviewedAt', {}))}>
                              {formatShortDateTime(item.review.reviewedAt, locale)}
                            </Fact>
                            <Fact label={m(message('development.review.revision', {}))} mono>
                              {item.review.revision ? shortRevision(item.review.revision) : notRecorded}
                            </Fact>
                          </div>
                          <p className="whitespace-pre-wrap break-words text-row text-text">{item.review.summary}</p>
                          <ul className="flex flex-col gap-1">
                            {item.review.evidence.map((evidence, index) => (
                              <li key={index} className="break-words font-mono text-meta text-text-secondary">
                                {evidence}
                              </li>
                            ))}
                          </ul>
                        </div>
                      </Card>
                    </section>
                  ) : null}

                  {item.dependencies.length ? (
                    <section className="flex flex-col gap-2">
                      <SectionTitle
                        title={m(message('development.dependencies', {}))}
                        count={item.dependencies.length}
                      />
                      <Card>
                        {item.dependencies.map((dependency) => {
                          const target = known.get(dependency);
                          return (
                            <div
                              key={dependency}
                              className="flex flex-wrap items-center gap-x-[10px] gap-y-[2px] border-t border-border px-[16px] py-[10px] first:border-t-0"
                            >
                              {target ? (
                                <ItemStageDot stage={target.stage} className="[&>span:last-child]:sr-only" />
                              ) : null}
                              <Link
                                to={detailPath(dependency)}
                                className={textLinkClass('inline', 'break-all font-mono text-meta')}
                              >
                                {dependency}
                              </Link>
                              {target ? <span className="min-w-0 text-row text-text">{target.title}</span> : null}
                            </div>
                          );
                        })}
                      </Card>
                    </section>
                  ) : null}
                </div>
              </div>

              <section className="flex flex-col gap-2">
                <SectionTitle title={m(message('development.executions', {}))} count={executions.length} />
                {executions.length ? (
                  <ExecutionTable executions={executions} selectedId={selected?.id ?? null} onSelect={setSelectedId} />
                ) : (
                  <p className="text-row text-text-muted">{m(message('development.noExecutions', {}))}</p>
                )}
              </section>
              {selected ? <ReportCard execution={selected} /> : null}

              <SourceDrawer
                itemId={item.id}
                index={openSource}
                source={openSource === null ? null : (item.sources[openSource] ?? null)}
                onClose={() => setOpenSource(null)}
              />
            </>
          ) : null}
        </PageBody>
      </main>
    </PageScaffold>
  );
}
