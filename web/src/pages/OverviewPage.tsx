import { productFailure } from '../../../src/shared/i18n/product-errors';
import { InlineNotice } from '../components/ui/PageScaffold';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { EntityLink } from '../components/runtime-board/EntityLink';
import { PanelSlot } from '../panel/PanelSlot';
import { useModules } from '../hooks/useModules';
import { DisclosureToggle } from '../components/ui/DisclosureToggle';
import { EmptyState, Skeleton } from '../components/ui/Notice';
import { StatusDot, type StatusTone } from '../components/ui/StatusDot';
import { MetricCard, MetricGrid, PageBody, PageHeader, PageScaffold } from '../components/ui/PageScaffold';
import { Panel } from '../components/ui/Panel';
import { RefreshFailedBanner } from '../components/ui/RefreshFailedBanner';
import { isTransportFailure } from '../lib/apiFetch';
import { useEntityNames } from '../hooks/useEntityNames';
import { useMessage, useLegacyMessage } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';
import { useEvents } from '../hooks/useEvents';
import { useNow } from '../hooks/useNow';
import { useGroupsList, type GroupListItem } from '../hooks/useGroupsList';
import { useIssues } from '../hooks/useIssues';
import { useRuntimeNow } from '../hooks/useRuntimeNow';
import { useRuntimeFormat } from '../hooks/useRuntimeFormat';
import { useSnapshotV2 } from '../hooks/useSnapshotV2';
import { shanghaiDate, useUsageLens } from '../hooks/useUsageLens';
import { formatClockTime, groupCategoryLabel, severityText, type GroupCategory } from '../lib/format';
import { groupPath } from '../lib/links';
import { cn } from '../lib/cn';
import { runtimeEventCopy } from '../lib/runtime-event-copy';
import { reviewOutcome } from '../lib/review-outcome';
import type { EventView } from '../types-events';
import type { SessionHealthStatus, SessionView } from '../types-snapshot-v2';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const REVIEW_KINDS = ['agent.review-fork-completed', 'agent.review-fork-failed'];

const CATEGORY_ORDER: GroupCategory[] = ['admin', 'book-qa', 'general-qa', 'teaching'];

const VISIBLE_PER_CATEGORY = 5;

type TileHealth = 'alert' | 'warn' | 'idle';

function healthOf(session: SessionView): SessionHealthStatus {
  return session.healthStatus ?? (session.currentTool ? 'running' : 'idle');
}

function lastActiveMs(group: GroupListItem): number {
  const t = group.lastActive ? Date.parse(group.lastActive) : NaN;
  return Number.isFinite(t) ? t : 0;
}

function splitCategoryTiles(
  groups: readonly GroupListItem[],
  tileHealth: (group: GroupListItem) => TileHealth,
): { shown: GroupListItem[]; folded: GroupListItem[] } {
  const shown = groups.slice(0, VISIBLE_PER_CATEGORY);
  const folded: GroupListItem[] = [];
  for (const g of groups.slice(VISIBLE_PER_CATEGORY)) {
    (tileHealth(g) === 'idle' ? folded : shown).push(g);
  }
  return { shown, folded };
}

function isRecentlyActive(group: GroupListItem, nowMs: number): boolean {
  if (group.archivedAt !== null || !group.lastActive) return false;
  const t = Date.parse(group.lastActive);
  return Number.isFinite(t) && nowMs - t <= THIRTY_DAYS_MS;
}

function GroupTile({
  group,
  health,
  running,
  todayTurns,
  todayCostUsd,
  todayCostKnown,
}: {
  group: GroupListItem;
  health: TileHealth;
  running: number;
  todayTurns: number;
  todayCostUsd: number;
  todayCostKnown: boolean;
}) {
  const navigate = useNavigate();
  const m = useMessage();
  const format = useRuntimeFormat();
  const parts: string[] = [];
  if (running > 0) parts.push(m(message('overview.tile.running', { n: running })));
  if (todayTurns > 0) parts.push(m(message('overview.tile.turnsToday', { n: todayTurns })));
  if (todayCostKnown && todayCostUsd > 0) parts.push(format.cost(todayCostUsd));
  return (
    <button
      type="button"
      data-group-tile={group.agentGroupId}
      data-group-health={health}
      data-entity-kind="agent_group"
      data-entity-id={group.agentGroupId}
      onClick={() => navigate(groupPath(group.agentGroupId))}
      className={cn(
        'flex min-w-0 flex-col gap-[6px] rounded-md border bg-surface px-[14px] py-[12px] text-left transition-colors hover:bg-hover focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent',
        'border-border',
      )}
    >
      <span className="flex items-center gap-[8px]">
        <strong
          className="min-w-0 flex-1 truncate text-[14px] font-semibold leading-[20px] text-text"
          title={group.name}
        >
          {group.name}
        </strong>
        {health === 'idle' ? null : (
          <StatusDot tone={health === 'alert' ? 'danger' : 'warning'} className="shrink-0">
            {health === 'alert' ? m(message('overview.tile.alert', {})) : m(message('overview.tile.warn', {}))}
          </StatusDot>
        )}
      </span>
      {parts.length > 0 ? (
        <span className="flex flex-wrap gap-x-[16px] text-meta tabular-nums text-text-muted">
          {parts.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </span>
      ) : null}
    </button>
  );
}

function FiringIssueStrip({
  issues,
  agentGroupName,
}: {
  issues: ReturnType<typeof useIssues>['issues'];
  agentGroupName: (id: string | null | undefined) => string | null;
}) {
  const m = useMessage();
  const legacy = useLegacyMessage();
  const format = useRuntimeFormat();
  if (issues.length === 0) return null;
  const heading = m(message('overview.firing.heading', {}));
  return (
    <section
      data-overview-section="firing-issues"
      aria-label={heading}
      className="flex flex-col rounded-md border border-border bg-surface"
    >
      <div className="flex items-baseline gap-[8px] px-[16px] pb-[8px] pt-[14px]">
        <h2 className="text-[15px] font-semibold leading-[20px] text-text">{heading}</h2>
        <span className="text-meta tabular-nums text-text-muted">{format.number(issues.length)}</span>
      </div>
      <ul className="flex flex-col gap-[2px] px-[4px] pb-[4px]">
        {issues.map((issue) => {
          const groupIds =
            issue.activeAgentGroupIds.length > 0 ? issue.activeAgentGroupIds : issue.affectedAgentGroupIds;
          const firstGroupId = groupIds[0] ?? null;
          const extraGroups = groupIds.length - (firstGroupId ? 1 : 0);
          const severe = issue.peakSeverity === 'error' || issue.peakSeverity === 'critical';
          return (
            <li
              key={issue.issueKey}
              data-severity={issue.peakSeverity}
              className="flex flex-col gap-[2px] rounded-sm px-[12px] py-[8px] hover:bg-hover md:min-h-[36px] md:flex-row md:items-center md:gap-[12px] md:py-0"
            >
              <span className="flex min-w-0 items-center gap-[8px] text-[14px] leading-[20px] text-text md:flex-1">
                <StatusDot tone={severe ? 'danger' : 'warning'} className="shrink-0" />
                <span className="min-w-0 truncate">{legacy(issue.titleMessage, issue.title)}</span>
              </span>
              <span className="flex items-center gap-[16px] pl-[15px] md:contents md:pl-0">
                <span className="block min-w-0 truncate md:w-[200px]">
                  {firstGroupId ? (
                    <EntityLink kind="agent_group" id={firstGroupId} intent="inline" className="no-underline">
                      {agentGroupName(firstGroupId)}
                      {extraGroups > 0 ? ` ${m(message('overview.firing.extraGroups', { n: extraGroups + 1 }))}` : ''}
                    </EntityLink>
                  ) : null}
                </span>
                <span className="md:w-[72px] md:text-right">
                  <EntityLink kind="issue" id={issue.issueKey} intent="inline" className="no-underline">
                    {m(message('overview.firing.details', {}))}
                  </EntityLink>
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function isLandedReview(event: EventView): boolean {
  return REVIEW_KINDS.includes(event.kind) && event.detail.verdict === 'changed';
}

function ActivityRow({
  event,
  agentGroupName,
  sessionName,
}: {
  event: EventView;
  agentGroupName: (id: string | null | undefined) => string | null;
  sessionName: (id: string | null | undefined) => string | null;
}) {
  const m = useMessage();
  const copy = runtimeEventCopy(event, m);
  const groupLabel = event.agentGroupId ? agentGroupName(event.agentGroupId) : null;
  const sessionLabel = event.sessionId ? sessionName(event.sessionId) : null;
  const showGroup = event.agentGroupId && !(sessionLabel && sessionLabel === groupLabel);
  const isReview = REVIEW_KINDS.includes(event.kind);
  const result = isReview ? reviewOutcome(event, m) : null;
  const tone: StatusTone = result
    ? 'positive'
    : event.severity === 'warn'
      ? 'warning'
      : event.severity === 'info'
        ? 'info'
        : 'danger';
  const level = result
    ? result.label
    : event.severity === 'warn'
      ? m({ key: 'severity.warning', params: {} })
      : event.severity === 'error'
        ? m({ key: 'severity.error', params: {} })
        : severityText(event.severity, m);
  return (
    <li
      data-event-id={event.id}
      data-event-kind={event.kind}
      className="flex flex-wrap items-center gap-x-[12px] gap-y-[4px] rounded-sm px-[12px] py-[8px] hover:bg-hover md:min-h-[40px] md:flex-nowrap md:gap-x-[16px]"
    >
      <span className="w-[56px] shrink-0 md:w-[88px]">
        <StatusDot tone={tone}>{level}</StatusDot>
      </span>
      <span className="w-[40px] shrink-0 text-meta tabular-nums text-text-muted md:w-[56px] md:text-row">
        {formatClockTime(event.occurredAt)}
      </span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-[8px] text-row md:w-[200px] md:flex-none">
        {showGroup ? (
          <EntityLink kind="agent_group" id={event.agentGroupId!} intent="inline" className="no-underline">
            {groupLabel}
          </EntityLink>
        ) : null}
        {event.sessionId ? (
          <EntityLink
            kind="session"
            id={event.sessionId}
            fromEventId={event.id}
            intent="inline"
            className="no-underline"
          >
            {sessionLabel}
          </EntityLink>
        ) : null}
      </span>
      <span className="min-w-0 basis-full text-[14px] leading-[20px] text-text md:flex-1 md:basis-0">
        {result ? (copy.explanation ?? copy.headline) : copy.headline}
      </span>
    </li>
  );
}

const WINDOW_STEP_MS = 5 * 60_000;

export default function OverviewPage() {
  const m = useMessage();
  const { modules } = useModules();
  const format = useRuntimeFormat();
  const pulseText = (value: number | null, display: (n: number) => string = format.number): string =>
    value == null ? m(message('overview.unsampled', {})) : display(value);
  const names = useEntityNames();
  const now = useRuntimeNow();
  const groupsList = useGroupsList();
  const groupsQuery = groupsList.meta;
  const snapshot = useSnapshotV2();
  const usage = useUsageLens();
  const firing = useIssues({ states: ['firing'], pollMs: 5000 });

  const clock = useNow(WINDOW_STEP_MS);
  const sinceMs = Math.floor(clock.getTime() / WINDOW_STEP_MS) * WINDOW_STEP_MS;
  const sinceIso = useMemo(() => new Date(sinceMs - 24 * 60 * 60 * 1000).toISOString(), [sinceMs]);
  const todayBucket = useMemo(() => shanghaiDate(sinceMs), [sinceMs]);

  const recentIncidents = useEvents({
    severities: ['error', 'warn', 'critical'],
    since: sinceIso,
    limit: 200,
    keepWhileRefetching: true,
  });
  const recentReviews = useEvents({ kinds: REVIEW_KINDS, since: sinceIso, limit: 100, keepWhileRefetching: true });
  const recentErrors = useEvents({
    severities: ['error', 'critical'],
    since: sinceIso,
    limit: 1,
    includeTotal: true,
    keepWhileRefetching: true,
  });

  const activity = useMemo(() => {
    const landed = recentReviews.data.filter(isLandedReview);
    const merged = new Map<string, EventView>();
    for (const event of [...recentIncidents.data, ...landed]) merged.set(event.id, event);
    return [...merged.values()].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  }, [recentIncidents.data, recentReviews.data]);

  const sessions = snapshot.data?.entities.sessions ?? [];
  const firingGroupIds = useMemo(
    () => new Set(firing.issues.flatMap((issue) => issue.activeAgentGroupIds)),
    [firing.issues],
  );
  const attentionGroupIds = useMemo(() => {
    const ids = new Set<string>();
    for (const s of sessions) {
      const h = healthOf(s);
      if (h === 'stuck' || h === 'error') ids.add(s.agentGroupId);
    }
    return ids;
  }, [sessions]);

  const visibleGroups = useMemo(
    () => groupsList.groups.filter((g) => isRecentlyActive(g, sinceMs)),
    [groupsList.groups, sinceMs],
  );

  const groupsByCategory = useMemo(() => {
    const map = new Map<GroupCategory, GroupListItem[]>();
    for (const g of visibleGroups) {
      const bucket = map.get(g.category) ?? [];
      bucket.push(g);
      map.set(g.category, bucket);
    }
    for (const bucket of map.values()) bucket.sort((a, b) => lastActiveMs(b) - lastActiveMs(a));
    return map;
  }, [visibleGroups]);

  const [expandedCategories, setExpandedCategories] = useState<ReadonlySet<GroupCategory>>(() => new Set());
  const toggleCategory = (category: GroupCategory) =>
    setExpandedCategories((prior) => {
      const next = new Set(prior);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });

  const todayUsageByGroup = useMemo(() => {
    const map = new Map<string, { turns: number; costUsd: number; costKnownTurns: number }>();
    for (const row of usage.series) {
      if (row.bucket !== todayBucket) continue;
      const prior = map.get(row.key) ?? { turns: 0, costUsd: 0, costKnownTurns: 0 };
      map.set(row.key, {
        turns: prior.turns + row.turns,
        costUsd: prior.costUsd + row.costUsd,
        costKnownTurns: prior.costKnownTurns + row.costKnownTurns,
      });
    }
    return map;
  }, [usage.series, todayBucket]);

  const refreshFailed =
    snapshot.data !== null &&
    [now.error, snapshot.error, firing.error, recentIncidents.error].some((error) => isTransportFailure(error));

  const freshness = {
    dataAt:
      snapshot.dataAt === null || groupsQuery.dataAt === null
        ? (snapshot.dataAt ?? groupsQuery.dataAt)
        : Math.min(snapshot.dataAt, groupsQuery.dataAt),
    fromSnapshot: snapshot.fromSnapshot || groupsQuery.fromSnapshot,
    failed: refreshFailed,
  };

  return (
    <PageScaffold data-lens="overview" className="h-full">
      <PageHeader title={m(message('overview.title', {}))} freshness={freshness} />
      <PageBody className="flex flex-col gap-[24px]">
        {refreshFailed ? (
          <RefreshFailedBanner
            onRetry={() => {
              void now.refresh();
              void snapshot.refresh();
              void firing.refresh();
              void recentIncidents.refresh();
            }}
          />
        ) : null}
        {now.error && !(refreshFailed && isTransportFailure(now.error)) ? (
          <InlineNotice tone="error">{m(productFailure('overview_now_read_failed', {}).message)}</InlineNotice>
        ) : null}
        {snapshot.error && !(refreshFailed && isTransportFailure(snapshot.error)) ? (
          <InlineNotice tone="error">{m(productFailure('overview_sessions_read_failed', {}).message)}</InlineNotice>
        ) : null}
        {firing.error && !(refreshFailed && isTransportFailure(firing.error)) ? (
          <InlineNotice tone="error">{m(productFailure('overview_issues_read_failed', {}).message)}</InlineNotice>
        ) : null}
        {usage.error ? <InlineNotice tone="error">{m(usage.error.message)}</InlineNotice> : null}
        {groupsList.error ? (
          <InlineNotice tone="error">{m(productFailure('overview_groups_read_failed', {}).message)}</InlineNotice>
        ) : null}
        <PanelSlot slot="overview.card" modules={modules} props={{}} />
        <section data-overview-section="pulse" className="flex flex-col gap-[12px]">
          <MetricGrid>
            <MetricCard
              label={m(message('overview.containers', {}))}
              value={
                now.data.containers.running == null
                  ? m(message('overview.unsampled', {}))
                  : pulseText(now.data.containers.running)
              }
            />
            <MetricCard
              label={m(message('overview.activeSessions', {}))}
              value={
                now.data.sessions.active == null
                  ? m(message('overview.unsampled', {}))
                  : pulseText(now.data.sessions.active)
              }
            />
            <MetricCard
              label={m(message('overview.errors24h', {}))}
              value={
                recentErrors.total == null ? m(message('overview.unsampled', {})) : format.number(recentErrors.total)
              }
            />
            <MetricCard
              label={m(message('overview.todayCost', {}))}
              value={
                now.data.cost.todayUsd == null
                  ? m(message('overview.unsampled', {}))
                  : format.cost(now.data.cost.todayUsd)
              }
            />
          </MetricGrid>
          <p
            data-overview-section="resources"
            className="flex flex-wrap gap-x-[16px] gap-y-[4px] px-[2px] text-meta tabular-nums text-text-muted md:gap-x-[24px]"
          >
            {(
              [
                [
                  'operationDetails.resourceMemory',
                  pulseText(now.data.resources.hostRssMb, (n) => `${Math.round(n)} MB`),
                ],
                ['operationDetails.resourceCpu', pulseText(now.data.resources.cpuLoad1m)],
                [
                  'operationDetails.resourceDatabase',
                  pulseText(now.data.resources.dbSizeMb, (n) => `${Math.round(n)} MB`),
                ],
                [
                  'operationDetails.resourceData',
                  pulseText(now.data.resources.dataDirMb, (n) => `${(n / 1024).toFixed(1)} GB`),
                ],
              ] as const
            ).map(([key, value]) => (
              <span key={key}>
                {m(message(key, {}))} <span className="text-text">{value}</span>
              </span>
            ))}
          </p>
        </section>

        <FiringIssueStrip issues={firing.issues} agentGroupName={names.agentGroupName} />

        <section data-overview-section="group-tiles" className="flex flex-col gap-[20px]">
          {groupsList.loading && visibleGroups.length === 0 ? (
            <Skeleton label={m(message('overview.loadingGroups', {}))} />
          ) : (
            CATEGORY_ORDER.map((category) => {
              const groups = groupsByCategory.get(category);
              if (!groups || groups.length === 0) return null;
              const tileHealth = (g: GroupListItem): TileHealth =>
                firingGroupIds.has(g.agentGroupId) ? 'alert' : attentionGroupIds.has(g.agentGroupId) ? 'warn' : 'idle';
              const { shown, folded } = splitCategoryTiles(groups, tileHealth);
              const expanded = expandedCategories.has(category);
              return (
                <div key={category} data-group-category={category} className="flex flex-col gap-[10px]">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-[16px] gap-y-[4px]">
                    <h2 className="text-h2 text-text">{groupCategoryLabel(category, m)}</h2>
                    {folded.length > 0 ? (
                      <DisclosureToggle expanded={expanded} onToggle={() => toggleCategory(category)}>
                        {expanded
                          ? m(message('overview.groups.showLess', {}))
                          : m(message('overview.groups.showMore', { n: folded.length }))}
                      </DisclosureToggle>
                    ) : null}
                  </div>
                  <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2 sm:gap-[12px] lg:grid-cols-3 xl:grid-cols-5">
                    {(expanded ? [...shown, ...folded] : shown).map((g) => {
                      const running = sessions.filter(
                        (s) => s.agentGroupId === g.agentGroupId && healthOf(s) === 'running',
                      ).length;
                      const health = tileHealth(g);
                      const todayUsage = todayUsageByGroup.get(g.agentGroupId);
                      return (
                        <GroupTile
                          key={g.agentGroupId}
                          group={g}
                          health={health}
                          running={running}
                          todayTurns={todayUsage?.turns ?? 0}
                          todayCostUsd={todayUsage?.costUsd ?? 0}
                          todayCostKnown={(todayUsage?.costKnownTurns ?? 0) > 0}
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </section>

        <section data-overview-section="activity" className="flex flex-col gap-[10px]">
          {recentIncidents.error || recentReviews.error ? (
            <InlineNotice tone="error">{m(productFailure('overview_activity_read_failed', {}).message)}</InlineNotice>
          ) : null}
          <Panel className="flex flex-col">
            <h2 className="px-[16px] pb-[4px] pt-[14px] text-[15px] font-semibold leading-[20px] text-text">
              {m(message('overview.activityTitle', {}))}
            </h2>
            {(recentIncidents.loading || recentReviews.loading) && activity.length === 0 ? (
              <Skeleton label={m(message('overview.loadingActivity', {}))} className="px-[16px] pb-[16px] pt-[8px]" />
            ) : activity.length === 0 && !recentIncidents.error && !recentReviews.error ? (
              <EmptyState title={m(message('overview.emptyActivity', {}))} />
            ) : activity.length > 0 ? (
              <div className="flex flex-col px-[4px] pb-[4px]">
                <div
                  aria-hidden
                  className="hidden items-center gap-[16px] px-[12px] py-[8px] text-meta text-text-muted md:flex"
                >
                  <span className="w-[88px] shrink-0">{m(message('overview.activityColumn.level', {}))}</span>
                  <span className="w-[56px] shrink-0">{m(message('overview.activityColumn.time', {}))}</span>
                  <span className="w-[200px] shrink-0">{m(message('overview.activityColumn.target', {}))}</span>
                  <span>{m(message('overview.activityColumn.content', {}))}</span>
                </div>
                <ul className="flex flex-col gap-[2px]">
                  {activity.map((event) => (
                    <ActivityRow
                      key={event.id}
                      event={event}
                      agentGroupName={names.agentGroupName}
                      sessionName={names.sessionName}
                    />
                  ))}
                </ul>
              </div>
            ) : null}
          </Panel>
        </section>
      </PageBody>
    </PageScaffold>
  );
}
