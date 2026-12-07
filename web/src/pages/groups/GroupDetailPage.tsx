import { ApiError, groupActionError, groupActionUnknown, readApiBody } from '../../lib/apiError';
import type { ProductFailure } from '../../../../src/shared/i18n/product-errors';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { IssueRow, ISSUE_COLUMNS } from '../../components/runtime-board/IssueRow';
import { SessionRow } from '../../components/runtime-board/SessionRow';
import { BackLink } from '../../components/ui/BackLink';
import { Button, buttonClass } from '../../components/ui/Button';
import { Table, TableCell, TableHead } from '../../components/ui/ListRow';
import { InlineNotice, PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { Notice } from '../../components/ui/Notice';
import { Panel } from '../../components/ui/Panel';
import { TabCount } from '../../components/ui/TabCount';
import { StatusDot } from '../../components/ui/StatusDot';
import { apiFetch } from '../../lib/apiFetch';
import { cn } from '../../lib/cn';
import { groupCategoryLabel } from '../../lib/format';
import { groupConfigPath, issuesPath, sessionPath } from '../../lib/links';
import { routeProblemText } from './routeProblem';
import { useMessage } from '../../i18n';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { useGroupsList } from '../../hooks/useGroupsList';
import { useModules } from '../../hooks/useModules';
import { PanelSlot } from '../../panel/PanelSlot';
import { useIssues } from '../../hooks/useIssues';
import { useNow } from '../../hooks/useNow';
import { useSnapshotV2 } from '../../hooks/useSnapshotV2';
import { useUsageLens } from '../../hooks/useUsageLens';
import type { SessionHealthStatus, SessionView } from '../../types-snapshot-v2';

const SEVEN_DAYS = 7;

const HEALTH_ORDER: Record<SessionHealthStatus, number> = { error: 0, stuck: 1, running: 2, idle: 3, dormant: 4 };

function healthOf(session: SessionView): SessionHealthStatus {
  return session.healthStatus ?? (session.currentTool ? 'running' : 'idle');
}

async function postGroupArchive(
  agentGroupId: string,
  archived: boolean,
): Promise<{ archived: boolean; archivedAt: string | null }> {
  const response = await apiFetch(`/api/runtime-board/groups/${encodeURIComponent(agentGroupId)}/archive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ archived }),
  });
  const body = ((await readApiBody(response)) ?? {}) as {
    ok?: boolean;
    archived?: boolean;
    archivedAt?: string | null;
    error?: string;
  };
  const action = archived ? 'archive' : 'unarchive';
  if (!response.ok || body.ok === false) throw groupActionError(response, body, agentGroupId, action);
  if (
    body.ok !== true ||
    typeof body.archived !== 'boolean' ||
    !(body.archivedAt === null || typeof body.archivedAt === 'string')
  ) {
    throw new ApiError(response.status, groupActionUnknown(agentGroupId, action));
  }
  return { archived: body.archived ?? archived, archivedAt: body.archivedAt ?? null };
}

function ArchiveToggle({
  agentGroupId,
  archivedAt,
  onChanged,
}: {
  agentGroupId: string;
  archivedAt: string | null;
  onChanged: () => void;
}) {
  const m = useMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ProductFailure | null>(null);
  const archived = archivedAt !== null;

  const toggle = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await postGroupArchive(agentGroupId, !archived);
      onChanged();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.failure : groupActionUnknown(agentGroupId, archived ? 'unarchive' : 'archive'),
      );
    } finally {
      setBusy(false);
    }
  }, [agentGroupId, archived, onChanged]);

  return (
    <div className="flex flex-col items-end gap-[4px] max-md:flex-1">
      <Button
        data-group-archive-toggle={agentGroupId}
        onClick={() => void toggle()}
        disabled={busy}
        className="max-md:w-full"
      >
        {busy
          ? m({ key: 'groups.detail.archiving', params: {} })
          : archived
            ? m({ key: 'groups.detail.unarchive', params: {} })
            : m({ key: 'groups.detail.archive', params: {} })}
      </Button>
      {error ? <p className="text-meta text-danger-text">{m(error.message)}</p> : null}
    </div>
  );
}

const SESSION_COLUMNS = 'md:grid-cols-[minmax(0,1fr)_320px_120px] md:gap-x-[16px]';

function SectionLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-xs text-row text-link outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      {children}
    </button>
  );
}

function Section({
  title,
  count,
  action,
  children,
  ...data
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
  [data: `data-${string}`]: string | undefined;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-[10px] md:gap-[12px]" {...data}>
      <div className="flex items-baseline gap-[8px]">
        <h2 className="text-h2 text-text">{title}</h2>
        <TabCount className="text-row">{count}</TabCount>
        <span className="grow" />
        {action}
      </div>
      {children}
    </section>
  );
}

function UsageFigure({
  label,
  value,
  detail,
  className,
}: {
  label: string;
  value: ReactNode;
  detail?: string;
  className?: string;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-[2px]', className)}>
      <span className="text-meta text-text-muted">{label}</span>
      <span className="text-[22px] font-semibold leading-[28px] tabular-nums text-text">{value}</span>
      {detail ? <span className="text-meta text-text-secondary">{detail}</span> : null}
    </div>
  );
}

export default function GroupDetailPage() {
  const params = useParams<{ id: string }>();
  const agentGroupId = params.id ?? '';
  const navigate = useNavigate();
  const now = useNow();
  const m = useMessage();
  const format = useRuntimeFormat();
  const { modules } = useModules();

  const groupsList = useGroupsList({ includeArchived: true });
  const group = useMemo(
    () => groupsList.groups.find((g) => g.agentGroupId === agentGroupId) ?? null,
    [groupsList.groups, agentGroupId],
  );

  const issuesResult = useIssues({ agentGroupId, pollMs: agentGroupId ? 5000 : 0 });
  const openIssues = useMemo(
    () => issuesResult.issues.filter((issue) => issue.state === 'firing' || issue.state === 'silenced'),
    [issuesResult.issues],
  );

  const snapshot = useSnapshotV2();
  const groupSessions = useMemo(() => {
    const sessions = (snapshot.data?.entities.sessions ?? []).filter((s) => s.agentGroupId === agentGroupId);
    return [...sessions].sort((a, b) => {
      const ha = HEALTH_ORDER[healthOf(a)];
      const hb = HEALTH_ORDER[healthOf(b)];
      if (ha !== hb) return ha - hb;
      const ta = Date.parse(a.lastActive ?? a.heartbeat.mtime ?? '') || 0;
      const tb = Date.parse(b.lastActive ?? b.heartbeat.mtime ?? '') || 0;
      return tb - ta;
    });
  }, [snapshot.data, agentGroupId]);
  const runningCount = useMemo(() => groupSessions.filter((s) => healthOf(s) === 'running').length, [groupSessions]);

  const usage = useUsageLens();
  const sevenDayUsage = useMemo(() => {
    const recentBuckets = new Set(usage.buckets.slice(-SEVEN_DAYS));
    let tokensIn = 0;
    let tokensOut = 0;
    let costUsd = 0;
    let estimatedCostUsd = 0;
    let costKnownTurns = 0;
    let turns = 0;
    for (const row of usage.series) {
      if (row.key !== agentGroupId || !recentBuckets.has(row.bucket)) continue;
      tokensIn += row.tokensIn;
      tokensOut += row.tokensOut;
      costUsd += row.costUsd;
      estimatedCostUsd += row.estimatedCostUsd;
      costKnownTurns += row.costKnownTurns;
      turns += row.turns;
    }
    return { tokensIn, tokensOut, costUsd, estimatedCostUsd, costKnownTurns, turns };
  }, [usage.buckets, usage.series, agentGroupId]);

  if (groupsList.loading && !group) {
    return (
      <PageScaffold data-lens="group-detail" className="h-full">
        <p className="px-[16px] py-[24px] text-meta text-text-muted md:px-[32px]">
          {m({ key: 'groups.detail.loadGroup', params: {} })}
        </p>
      </PageScaffold>
    );
  }

  if (!group) {
    return (
      <PageScaffold data-lens="group-detail" className="h-full">
        <PageBody className="py-[48px] text-center text-body text-text-muted">
          {groupsList.error
            ? m({ key: 'groups.detail.loadFailed', params: { error: groupsList.error } })
            : m({ key: 'groups.detail.notFound', params: {} })}
        </PageBody>
      </PageScaffold>
    );
  }

  const archived = group.archivedAt !== null;
  const firstModel = group.modelRoutes[0]?.model ?? m({ key: 'groups.modelUnconfigured', params: {} });
  const routesText = group.routeError
    ? m({ key: 'groups.detail.routeSummaryInvalid', params: { topics: group.boundChannels } })
    : group.modelRoutes.length > 1
      ? m({
          key: 'groups.detail.routeSummaryMore',
          params: { model: firstModel, routes: group.modelRoutes.length, topics: group.boundChannels },
        })
      : m({ key: 'groups.detail.routeSummary', params: { model: firstModel, topics: group.boundChannels } });

  return (
    <PageScaffold data-lens="group-detail" data-group-archived={archived ? 'true' : 'false'} className="h-full">
      <div className="px-[16px] pt-[20px] md:px-[32px] md:pt-[20px]">
        <BackLink to="/groups">{m({ key: 'groups.detail.backToList', params: {} })}</BackLink>
      </div>
      <PageHeader
        stackActions
        className="pt-[12px] md:pt-[12px]"
        eyebrow={m({ key: 'groups.eyebrow', params: {} })}
        title={group.name}
        note={
          <span className="flex flex-col gap-[4px] pt-[6px] md:flex-row md:flex-wrap md:items-center md:gap-x-[16px] md:gap-y-[4px]">
            <span className="flex flex-wrap items-center gap-x-[16px] gap-y-[4px]">
              <span className="text-text-secondary">{groupCategoryLabel(group.category, m)}</span>
              {archived ? (
                <span
                  data-group-archived-badge
                  className="inline-flex items-center rounded-xs border border-border px-[6px] py-[1px] text-meta font-semibold text-text-muted"
                >
                  {m({ key: 'groups.detail.archivedAt', params: { time: format.absolute(group.archivedAt) } })}
                </span>
              ) : null}
              <StatusDot tone={runningCount > 0 ? 'positive' : 'idle'} className="text-[13px] leading-[18px]">
                <span className="tabular-nums text-text-secondary">
                  {runningCount > 0
                    ? m({
                        key: 'groups.detail.containerStatus',
                        params: { running: runningCount, sessions: group.sessions },
                      })
                    : m({ key: 'groups.detail.containerIdle', params: { sessions: group.sessions } })}
                </span>
              </StatusDot>
            </span>
            <span>{routesText}</span>
          </span>
        }
        actions={
          <>
            <Link
              to={groupConfigPath(agentGroupId)}
              data-group-edit-config
              className={buttonClass({ variant: 'secondary', className: 'max-md:flex-1' })}
            >
              {m({ key: 'groups.detail.editConfig', params: {} })}
            </Link>
            <ArchiveToggle
              agentGroupId={agentGroupId}
              archivedAt={group.archivedAt}
              onChanged={() => void groupsList.refresh()}
            />
          </>
        }
      />

      <PageBody className="flex flex-col gap-[16px] md:gap-[24px]">
        {group.routeError ? (
          <Notice
            tone="warn"
            title={m({ key: 'groups.routeInvalid', params: {} })}
            data-route-error={group.routeError.reason}
          >
            {m(routeProblemText(group.routeError, 'full'))}
          </Notice>
        ) : null}
        <PanelSlot slot="group.panel" modules={modules} props={{ agentGroupId }} />
        <Section
          data-group-section="issues"
          title={m({ key: 'groups.detail.issues', params: {} })}
          count={openIssues.length > 0 ? openIssues.length : undefined}
          action={
            <SectionLink onClick={() => navigate(issuesPath({ filterAgentGroupId: agentGroupId }))}>
              {m({ key: 'groups.detail.viewAllIssues', params: {} })}
            </SectionLink>
          }
        >
          {issuesResult.loading && issuesResult.issues.length === 0 ? (
            <p className="text-meta text-text-muted">{m({ key: 'groups.detail.loadIssues', params: {} })}</p>
          ) : openIssues.length === 0 ? (
            <p className="text-meta text-text-muted">{m({ key: 'groups.detail.noOpenIssues', params: {} })}</p>
          ) : (
            <Table>
              <TableHead className="max-md:hidden">
                <div className={ISSUE_COLUMNS.status}>{m({ key: 'col.state', params: {} })}</div>
                <TableCell head>{m({ key: 'col.problem', params: {} })}</TableCell>
                <div className={ISSUE_COLUMNS.sessions}>
                  {m({ key: 'groups.detail.issueColumnSessions', params: {} })}
                </div>
                <div className={ISSUE_COLUMNS.count}>{m({ key: 'col.count', params: {} })}</div>
                <div className={ISSUE_COLUMNS.last}>{m({ key: 'col.last', params: {} })}</div>
              </TableHead>
              <div className="flex flex-col gap-[2px]">
                {openIssues.map((issue) => {
                  const n = issue.affectedSessionIds.length;
                  return (
                    <IssueRow
                      key={issue.issueKey}
                      issue={issue}
                      entityLabel={n > 0 ? m({ key: 'groups.detail.issueSessionsCell', params: { n } }) : ''}
                      selected={false}
                      onSelect={(issueKey) => navigate(issuesPath({ filterAgentGroupId: agentGroupId, issueKey }))}
                    />
                  );
                })}
              </div>
            </Table>
          )}
        </Section>

        <Section
          data-group-section="sessions"
          title={m({ key: 'groups.detail.sessions', params: {} })}
          count={groupSessions.length > 0 ? groupSessions.length : undefined}
        >
          {snapshot.loading && !snapshot.data ? (
            <p className="text-meta text-text-muted">{m({ key: 'groups.detail.loadSessions', params: {} })}</p>
          ) : groupSessions.length === 0 ? (
            <p className="text-meta text-text-muted">{m({ key: 'groups.detail.noSessions', params: {} })}</p>
          ) : (
            <Table>
              <TableHead className="max-md:hidden md:gap-x-[16px]">
                <TableCell head>{m({ key: 'groups.detail.sessionColumn.session', params: {} })}</TableCell>
                <TableCell head width={320}>
                  {m({ key: 'groups.detail.sessionColumn.status', params: {} })}
                </TableCell>
                <TableCell head width={120} align="right">
                  {m({ key: 'groups.detail.sessionColumn.lastActive', params: {} })}
                </TableCell>
              </TableHead>
              <ul className="flex flex-col gap-[2px]">
                {groupSessions.map((session) => (
                  <li key={session.id}>
                    <SessionRow
                      session={session}
                      selected={false}
                      onSelect={(id) => navigate(sessionPath(id))}
                      now={now}
                      columns={SESSION_COLUMNS}
                    />
                  </li>
                ))}
              </ul>
            </Table>
          )}
        </Section>

        <Section
          data-group-section="usage"
          title={m({ key: 'groups.detail.usage', params: {} })}
          action={
            <SectionLink onClick={() => navigate('/usage')}>
              {m({ key: 'groups.detail.viewUsage', params: {} })}
            </SectionLink>
          }
        >
          {usage.loading && usage.series.length === 0 ? (
            <p className="text-meta text-text-muted">{m({ key: 'groups.detail.loadUsage', params: {} })}</p>
          ) : sevenDayUsage.turns === 0 ? (
            <p className="text-meta text-text-muted">{m({ key: 'groups.detail.noUsage', params: {} })}</p>
          ) : (
            <Panel
              data-usage-card
              className="flex flex-wrap gap-x-[32px] gap-y-[16px] p-[16px] md:gap-x-[40px] md:px-[20px]"
            >
              <UsageFigure
                label={m({ key: 'groups.detail.turns', params: {} })}
                value={sevenDayUsage.turns}
                className="max-md:w-[120px]"
              />
              <UsageFigure
                label={m({ key: 'groups.detail.tokenUsage', params: {} })}
                value={format.compact(sevenDayUsage.tokensIn + sevenDayUsage.tokensOut)}
                detail={m({
                  key: 'groups.detail.tokenDetail',
                  params: {
                    input: format.compact(sevenDayUsage.tokensIn),
                    output: format.compact(sevenDayUsage.tokensOut),
                  },
                })}
                className="max-md:order-last max-md:w-full"
              />
              <UsageFigure
                label={m({ key: 'groups.detail.cost', params: {} })}
                value={
                  sevenDayUsage.costKnownTurns > 0
                    ? format.cost(sevenDayUsage.costUsd, sevenDayUsage.estimatedCostUsd > 0)
                    : '—'
                }
                detail={
                  sevenDayUsage.costKnownTurns < sevenDayUsage.turns
                    ? m({
                        key: 'groups.detail.costKnownTurns',
                        params: { known: sevenDayUsage.costKnownTurns, turns: sevenDayUsage.turns },
                      })
                    : sevenDayUsage.estimatedCostUsd > 0
                      ? m({ key: 'groups.detail.costEstimated', params: {} })
                      : m({ key: 'groups.detail.costAuthoritative', params: {} })
                }
                className="max-md:w-[120px]"
              />
            </Panel>
          )}
          {usage.error ? <InlineNotice tone="warn">{m(usage.error.message)}</InlineNotice> : null}
        </Section>
      </PageBody>
    </PageScaffold>
  );
}
