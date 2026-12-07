import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { Button } from '../components/ui/Button';
import { FilterSelect } from '../components/ui/FilterSelect';
import { EmptyState, ErrorState, Notice, Skeleton } from '../components/ui/Notice';
import { PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { Severity } from '../components/ui/Severity';
import { StatusDot, type StatusTone } from '../components/ui/StatusDot';
import { TabCount } from '../components/ui/TabCount';
import { TextLink, textLinkClass } from '../components/ui/TextLink';
import { useEntityNames } from '../hooks/useEntityNames';
import { useIssues } from '../hooks/useIssues';
import { RefreshFailedBanner } from '../components/ui/RefreshFailedBanner';
import { isTransportFailure } from '../lib/apiFetch';
import { useSnapshotV2 } from '../hooks/useSnapshotV2';
import { cn } from '../lib/cn';
import { useRuntimeFormat } from '../hooks/useRuntimeFormat';
import { groupPath, problemPath } from '../lib/links';
import { useLegacyMessage, useMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';
import type { IssueGroupView } from '../types-events';

const RECENTLY_STOPPED_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_PREVIEW = 5;

type ProblemTableMode = 'active' | 'settled' | 'history';

const COL_STATUS = 'w-[64px] shrink-0 order-last md:order-first md:w-[88px]';
const COL_GROUPS = 'hidden w-[200px] shrink-0 md:block';
const COL_COUNT = 'hidden w-[72px] shrink-0 text-right tabular-nums md:block';
const COL_FIRST = 'hidden w-[88px] shrink-0 text-right md:block';
const COL_LAST = 'hidden w-[96px] shrink-0 text-right md:block';

function isRecentlyStopped(issue: IssueGroupView, nowMs: number): boolean {
  return issue.state === 'resolved' && nowMs - Date.parse(issue.lastSeenAt) <= RECENTLY_STOPPED_MS;
}

function severityLabel(issue: IssueGroupView, m: ReturnType<typeof useMessage>): string {
  return issue.peakSeverity === 'critical' || issue.peakSeverity === 'error'
    ? m({ key: 'severity.error', params: {} })
    : m({ key: 'severity.warning', params: {} });
}

function statusLabel(issue: IssueGroupView, mode: ProblemTableMode, m: ReturnType<typeof useMessage>): string {
  if (mode === 'settled') return m({ key: 'state.stopped', params: {} });
  if (issue.state === 'silenced') return m({ key: 'state.silenced', params: {} });
  if (issue.state === 'resolved') return m({ key: 'state.resolved', params: {} });
  return m({ key: 'state.archived', params: {} });
}

function statusTone(issue: IssueGroupView, mode: ProblemTableMode): StatusTone {
  if (mode === 'settled') return 'idle';
  if (issue.state === 'silenced') return 'warning';
  if (issue.state === 'resolved') return 'positive';
  return 'idle';
}

function ProblemStatus({ issue, mode }: { issue: IssueGroupView; mode: ProblemTableMode }) {
  const m = useMessage();
  if (mode === 'active') {
    const level = issue.peakSeverity === 'critical' || issue.peakSeverity === 'error' ? 'error' : 'warn';
    return <Severity level={level} label={severityLabel(issue, m)} />;
  }
  return <StatusDot tone={statusTone(issue, mode)}>{statusLabel(issue, mode, m)}</StatusDot>;
}

function ScopeChip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <Button size="sm" onClick={onClear}>
      {label}
      <X size={12} aria-hidden />
    </Button>
  );
}

function ProblemRow({
  issue,
  groupLabel,
  filterAgentGroupId,
  mode,
}: {
  issue: IssueGroupView;
  groupLabel: string;
  filterAgentGroupId?: string;
  mode: ProblemTableMode;
}) {
  const m = useMessage();
  const legacy = useLegacyMessage();
  const format = useRuntimeFormat();
  const groupIds = mode === 'history' ? issue.affectedAgentGroupIds : issue.activeAgentGroupIds;
  const primaryGroupId = groupIds[0] ?? null;
  const lastValue = mode === 'history' ? format.shortDate(issue.lastSeenAt) : format.relative(issue.lastSeenAt);
  const join = m(message('usage.listJoin', {}));
  const foldedWhen =
    mode === 'settled'
      ? m(message('problems.settledWhen', { when: lastValue }))
      : mode === 'history'
        ? m(message('problems.lastWhen', { when: lastValue }))
        : lastValue;
  const folded = [groupLabel, m({ key: 'detail.count', params: { n: issue.occurrenceCount } }), foldedWhen].join(join);

  return (
    <div
      role="row"
      data-issue-id={issue.issueKey}
      data-issue-state={issue.state}
      data-state={issue.state}
      data-severity={issue.peakSeverity}
      data-first-seen={issue.firstSeenAt}
      data-last-seen={issue.lastSeenAt}
      data-occurrence-count={issue.occurrenceCount}
      className="flex items-center gap-[12px] rounded-sm px-[12px] py-[9px] text-row transition-colors hover:bg-hover md:gap-[16px] md:py-[10px]"
    >
      <div role="cell" className={COL_STATUS}>
        <ProblemStatus issue={issue} mode={mode} />
      </div>
      <div role="cell" className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <Link
          to={problemPath(issue.issueKey, { filterAgentGroupId })}
          data-problem-link
          className="min-w-0 font-medium text-text hover:text-link hover:underline hover:decoration-1 hover:underline-offset-2 md:font-normal"
        >
          {legacy(issue.titleMessage, issue.title)}
        </Link>
        <span data-problem-folded className="truncate text-meta text-text-muted md:hidden">
          {folded}
        </span>
      </div>
      <div role="cell" className={cn(COL_GROUPS, 'text-text-secondary')}>
        {primaryGroupId ? (
          <Link
            to={groupPath(primaryGroupId)}
            className={cn(textLinkClass('row'), 'text-text-secondary hover:text-link hover:underline')}
          >
            {groupLabel}
          </Link>
        ) : (
          <span className="text-text-muted">{m({ key: 'detail.host', params: {} })}</span>
        )}
      </div>
      <div role="cell" className={COL_COUNT}>
        {format.number(issue.occurrenceCount)}
      </div>
      <div role="cell" className={cn(COL_FIRST, 'text-text-muted')} title={format.absolute(issue.firstSeenAt)}>
        {format.shortDate(issue.firstSeenAt)}
      </div>
      <div role="cell" className={cn(COL_LAST, 'text-text-muted')} title={format.absolute(issue.lastSeenAt)}>
        {lastValue}
      </div>
    </div>
  );
}

function ProblemTable({
  issues,
  groupLabel,
  filterAgentGroupId,
  mode,
}: {
  issues: IssueGroupView[];
  groupLabel: (issue: IssueGroupView, mode: ProblemTableMode) => string;
  filterAgentGroupId?: string;
  mode: ProblemTableMode;
}) {
  const m = useMessage();
  return (
    <div role="table" data-problems-table className="flex flex-col rounded-md border border-border bg-surface p-[4px]">
      <div role="row" className="hidden items-center gap-[16px] px-[12px] py-[8px] text-meta text-text-muted md:flex">
        <div role="columnheader" className={COL_STATUS}>
          {m({ key: 'col.state', params: {} })}
        </div>
        <div role="columnheader" className="min-w-0 flex-1">
          {m({ key: 'col.problem', params: {} })}
        </div>
        <div role="columnheader" className={COL_GROUPS}>
          {m({ key: mode === 'history' ? 'col.groupsPast' : 'col.groups', params: {} })}
        </div>
        <div role="columnheader" className={COL_COUNT}>
          {m({ key: 'col.count', params: {} })}
        </div>
        <div role="columnheader" className={COL_FIRST}>
          {m({ key: 'col.first', params: {} })}
        </div>
        <div role="columnheader" className={COL_LAST}>
          {m({ key: mode === 'settled' ? 'col.settledAt' : 'col.last', params: {} })}
        </div>
      </div>
      <div className="flex flex-col gap-[2px]">
        {issues.map((issue) => (
          <ProblemRow
            key={issue.issueKey}
            issue={issue}
            groupLabel={groupLabel(issue, mode)}
            filterAgentGroupId={filterAgentGroupId}
            mode={mode}
          />
        ))}
      </div>
    </div>
  );
}

function SectionHeading({ title, count }: { title: string; count: number }) {
  const format = useRuntimeFormat();
  return (
    <div className="flex items-baseline gap-[8px]">
      <h2 className="text-h2 text-text">{title}</h2>
      <TabCount className="text-row">{format.number(count)}</TabCount>
    </div>
  );
}

function ProblemSection({
  title,
  count,
  issues,
  groupLabel,
  filterAgentGroupId,
  mode,
  children,
}: {
  title: string;
  count: number;
  issues: IssueGroupView[];
  groupLabel: (issue: IssueGroupView, mode: ProblemTableMode) => string;
  filterAgentGroupId?: string;
  mode: ProblemTableMode;
  children?: React.ReactNode;
}) {
  if (issues.length === 0) return null;
  return (
    <section data-problems-section={mode} className="flex flex-col gap-[10px]">
      <SectionHeading title={title} count={count} />
      <ProblemTable issues={issues} groupLabel={groupLabel} filterAgentGroupId={filterAgentGroupId} mode={mode} />
      {children}
    </section>
  );
}

export default function ProblemsPage() {
  const m = useMessage();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const names = useEntityNames();
  const snapshot = useSnapshotV2();
  const taskId = params.get('filter.task')?.trim() || undefined;
  const sessionId = params.get('filter.session')?.trim() || undefined;
  const agentGroupId = params.get('filter.agentGroup')?.trim() || undefined;
  const eventId = params.get('id')?.trim() || undefined;
  const fromEventId = params.get('from')?.trim() || undefined;
  const result = useIssues({ taskId, sessionId, agentGroupId, eventId });
  const archived = useIssues({ taskId, sessionId, agentGroupId, states: ['expired'], pollMs: 0 });
  const [archiveOpen, setArchiveOpen] = useState(false);

  const legacyIssueKey = params.get('issue')?.trim() || result.resolvedIssueKey || null;
  useEffect(() => {
    if (!legacyIssueKey) return;
    navigate(
      problemPath(legacyIssueKey, {
        filterTaskId: taskId,
        filterSessionId: sessionId,
        filterAgentGroupId: agentGroupId,
        fromEventId,
      }),
      { replace: true },
    );
  }, [agentGroupId, fromEventId, legacyIssueKey, navigate, sessionId, taskId]);

  function updateParam(key: string, value?: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next);
  }

  const groupLabel = (issue: IssueGroupView, mode: ProblemTableMode) => {
    const groupIds = mode === 'history' ? issue.affectedAgentGroupIds : issue.activeAgentGroupIds;
    const groups = groupIds.map((id) => names.agentGroupName(id) ?? id);
    return groups.length <= 1
      ? (groups[0] ?? m({ key: 'detail.host', params: {} }))
      : m({ key: 'problems.groupSummary', params: { group: groups[0], n: groups.length } });
  };

  const now = Date.now();
  const ongoing = result.issues.filter((issue) => issue.state === 'firing');
  const recentlyStopped = result.issues.filter((issue) => isRecentlyStopped(issue, now));
  const archive = useMemo(() => {
    const map = new Map<string, IssueGroupView>();
    for (const issue of [...archived.issues, ...result.issues]) {
      if (
        issue.state === 'expired' ||
        issue.state === 'silenced' ||
        (issue.state === 'resolved' && !isRecentlyStopped(issue, now))
      ) {
        map.set(issue.issueKey, issue);
      }
    }
    return [...map.values()].sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
  }, [archived.issues, now, result.issues]);
  const shownArchive = archiveOpen ? archive : archive.slice(0, ARCHIVE_PREVIEW);

  const agentOptions = [
    { value: '', label: m(message('problems.filterAll', {})) },
    ...(snapshot.data?.entities.agentGroups ?? []).map((g) => ({ value: g.id, label: g.name })),
  ];
  if (agentGroupId && !agentOptions.some((option) => option.value === agentGroupId)) {
    agentOptions.push({ value: agentGroupId, label: names.agentGroupName(agentGroupId) ?? agentGroupId });
  }
  const refreshFailed = isTransportFailure(result.error) && result.issues.length > 0;
  const nothingToShow =
    !result.loading &&
    !archived.loading &&
    !result.error &&
    ongoing.length + recentlyStopped.length + archive.length === 0;

  return (
    <PageScaffold data-lens="problems" className="h-full">
      <main id="main-content" className="flex min-h-0 flex-1 flex-col">
        <PageHeader eyebrow={m(message('shell.nav.ops', {}))} title={m({ key: 'problems.title', params: {} })}>
          <div className="flex flex-wrap items-center gap-[12px]">
            <FilterSelect
              label={m({ key: 'col.groups', params: {} })}
              value={agentGroupId ?? ''}
              options={agentOptions}
              onChange={(value) => updateParam('filter.agentGroup', value || undefined)}
            />
            {taskId ? (
              <ScopeChip
                label={m({ key: 'problems.filterTask', params: { name: names.taskName(taskId) ?? '' } })}
                onClear={() => updateParam('filter.task')}
              />
            ) : null}
            {sessionId ? (
              <ScopeChip
                label={m({ key: 'problems.filterSession', params: { name: names.sessionName(sessionId) ?? '' } })}
                onClear={() => updateParam('filter.session')}
              />
            ) : null}
            <span className="text-meta text-text-muted">{m({ key: 'problems.recentWindow', params: {} })}</span>
          </div>
        </PageHeader>
        <PageBody className="flex flex-col gap-[24px]">
          {!result.complete ? (
            <Notice tone="info">{m({ key: 'problems.banner.window', params: { n: result.scannedEventCount } })}</Notice>
          ) : null}
          {result.error && refreshFailed ? <RefreshFailedBanner onRetry={() => void result.refresh()} /> : null}
          {result.error && !refreshFailed ? (
            <ErrorState
              title={m({ key: 'problems.error', params: { error: result.error.message } })}
              className="items-start px-0 text-left"
            />
          ) : null}
          {result.loading && result.issues.length === 0 ? (
            <Skeleton label={m({ key: 'problems.loading', params: {} })} />
          ) : null}
          {nothingToShow ? <EmptyState title={m(message('problems.empty', {}))} /> : null}
          <ProblemSection
            title={m({ key: 'problems.section.ongoing', params: {} })}
            count={ongoing.length}
            issues={ongoing}
            groupLabel={groupLabel}
            filterAgentGroupId={agentGroupId}
            mode="active"
          />
          <ProblemSection
            title={m({ key: 'problems.section.stopped', params: {} })}
            count={recentlyStopped.length}
            issues={recentlyStopped}
            groupLabel={groupLabel}
            filterAgentGroupId={agentGroupId}
            mode="settled"
          />
          {archived.loading && archive.length === 0 ? (
            <Skeleton label={m({ key: 'problems.loadingArchive', params: {} })} />
          ) : null}
          <ProblemSection
            title={m({ key: 'problems.section.archive', params: {} })}
            count={archive.length}
            issues={shownArchive}
            groupLabel={groupLabel}
            filterAgentGroupId={agentGroupId}
            mode="history"
          >
            {!archiveOpen && archive.length > ARCHIVE_PREVIEW ? (
              <div className="px-[16px]">
                <TextLink intent="action" onClick={() => setArchiveOpen(true)}>
                  {m(message('problems.showRest', { n: archive.length - ARCHIVE_PREVIEW }))}
                </TextLink>
              </div>
            ) : null}
          </ProblemSection>
        </PageBody>
      </main>
    </PageScaffold>
  );
}
