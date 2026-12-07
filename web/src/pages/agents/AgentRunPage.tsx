import { useEffect, useMemo } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMessage } from '../../i18n';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useSnapshotV2 } from '../../hooks/useSnapshotV2';
import { agentRunPath, agentRunsPath, agentSessionPath } from '../../lib/links';
import { sessionFailure } from '../../lib/apiError';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { Button } from '../../components/ui/Button';
import { Notice, Skeleton } from '../../components/ui/Notice';
import { textLinkClass } from '../../components/ui/TextLink';
import type { AgentRunRow } from '../../../../src/shared/contracts/shared/agent-runs-wire';
import { ConversationView } from '../sessions/ConversationView';
import { AgentInfoContent, AgentInfoPanel, useInfoPanelOpen } from './AgentInfoPanel';
import { AgentPageHeader, BackLine, HeaderStatus, InfoToggle, ToneDot } from './AgentPageHeader';
import { dayAndClock, durationText } from './agentsFormat';
import { costText } from './agentsCost';
import { isBackgroundSession, sessionTitle } from './agentsModel';
import { useAgentRuns } from './useAgentRuns';
import { useSessionReading } from './useSessionReading';
import {
  sessionDrawerUrl,
  sessionUsageUrl,
  useFetchJson,
  type SessionDrawerData,
  type SessionUsageData,
} from '../../hooks/useSessionDetail';
import { judgementText, readText, runKindText, runStatus, runTitle, wakeSourceText } from './runWords';

type MessageRenderer = ReturnType<typeof useMessage>;

const MAX_PAGES = 10;

function summaryText(row: AgentRunRow, m: MessageRenderer): string {
  const status = runStatus(row, m);
  const separator = m({ key: 'agents.listSeparator', params: {} });
  return [
    status.word,
    row.turns > 0 ? m({ key: 'agents.run.turns', params: { n: row.turns } }) : null,
    durationText(row.durationMs, m),
    costText(row.costUsd, row.costEstimated, m),
  ]
    .filter((part): part is string => Boolean(part))
    .join(separator);
}

function SoulBasis({ row }: { row: AgentRunRow }) {
  const m = useMessage();
  const judgement = row.soul?.judgement;
  if (!row.soul) return null;
  const decision = judgementText(row, m);
  const read = readText(judgement?.read, m);
  return (
    <section
      className="flex max-w-[640px] flex-col gap-[8px] rounded-md border border-border bg-surface px-[14px] py-[12px]"
      data-soul-basis
    >
      <h2 className="text-[12px] font-semibold leading-[16px] text-text-muted">
        {m({ key: 'agents.run.judgement', params: {} })}
      </h2>
      <p className="flex items-center gap-[6px] text-[13px] leading-[18px] text-text">
        <ToneDot tone={decision.tone} />
        <span>{decision.word}</span>
        {decision.reason ? <span className="text-text-secondary">{decision.reason}</span> : null}
      </p>
      {row.soul.sources.length > 0 ? (
        <p className="text-[13px] leading-[18px] text-text-secondary">
          {m({
            key: 'agents.run.wokenBy',
            params: {
              sources: row.soul.sources
                .map((entry) => wakeSourceText(entry.source, m))
                .join(m({ key: 'agents.listSeparator', params: {} })),
            },
          })}
        </p>
      ) : null}
      {read ? (
        <p className="text-[13px] leading-[18px] text-text-secondary">
          {m({ key: 'agents.run.read', params: { read } })}
        </p>
      ) : null}
      {judgement && judgement.basis.length > 0 ? (
        <div className="flex flex-col gap-[4px]">
          <span className="text-[12px] leading-[16px] text-text-muted">
            {m({ key: 'agents.run.basis', params: {} })}
          </span>
          <ul className="flex flex-col gap-[2px]">
            {judgement.basis.map((item) => (
              <li key={`${item.kind}:${item.id}`} className="text-[13px] leading-[18px] text-text">
                {item.label}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {judgement && judgement.calls.length > 0 ? (
        <p className="text-[12px] leading-[16px] text-text-muted">
          {judgement.calls
            .map((call) => m({ key: 'agents.run.calls', params: { tool: call.tool, n: call.calls } }))
            .join(m({ key: 'agents.listSeparator', params: {} }))}
        </p>
      ) : null}
    </section>
  );
}

function EndLine({ row, agentGroupId }: { row: AgentRunRow; agentGroupId: string }) {
  const m = useMessage();
  const snapshot = useSnapshotV2();
  if (row.status === 'running') return null;
  const status = runStatus(row, m);
  const ended = dayAndClock(row.endedAt, m, { seconds: true });
  const text =
    row.status === 'succeeded'
      ? m({ key: 'agents.run.endSucceeded', params: {} })
      : row.status === 'failed'
        ? row.failureReason
          ? m({ key: 'agents.run.endFailedReason', params: { reason: row.failureReason } })
          : m({ key: 'agents.run.endFailed', params: {} })
        : row.status === 'cancelled'
          ? m({ key: 'agents.run.endCancelled', params: {} })
          : m({ key: 'agents.run.endUnknown', params: {} });
  const own = snapshot.data?.entities.sessions.find((session) => session.id === row.sessionId);
  const destination = row.source.fromSessionId
    ? { id: row.source.fromSessionId, name: row.source.fromSessionName ?? row.source.fromSessionId }
    : own && !isBackgroundSession(own)
      ? { id: own.id, name: sessionTitle(own) }
      : null;
  return (
    <p
      className="flex flex-wrap items-center gap-[8px] pt-[8px] text-[13px] leading-[18px] text-text-secondary"
      data-run-end
    >
      <ToneDot tone={status.tone} />
      {ended ? <span className="tabular-nums">{ended}</span> : null}
      <span>{text}</span>
      {destination && row.status === 'succeeded' ? (
        <>
          <span>{m({ key: 'agents.run.sentTo', params: {} })}</span>
          <Link to={agentSessionPath(agentGroupId, destination.id)} className={textLinkClass('go')}>
            {destination.name}
          </Link>
        </>
      ) : null}
    </p>
  );
}

function RunReader({ agentGroupId, row }: { agentGroupId: string; row: AgentRunRow }) {
  const m = useMessage();
  const reading = useSessionReading(row.sessionId, row.taskId);
  const { drawer } = reading;
  const label = `${runKindText(row, m)} ${runTitle(row, m)}`;
  if (drawer.error)
    return (
      <Notice
        tone="error"
        title={m({ key: 'sessions.sessionHistoryFailed', params: {} })}
        action={
          <Button size="sm" onClick={() => void drawer.refresh()}>
            {m({ key: 'agents.retry', params: {} })}
          </Button>
        }
      >
        {m(sessionFailure(drawer.error, productFailure('session_read_failed', {})).message)}
      </Notice>
    );
  if (drawer.loading && !drawer.data)
    return <Skeleton label={m({ key: 'sessions.loadingSessionHistory', params: {} })} />;
  return (
    <>
      <ConversationView {...reading.conversation} onlyTurnId={row.taskId} runLabel={row.taskId ? label : null} />
      <SoulBasis row={row} />
      <EndLine row={row} agentGroupId={agentGroupId} />
    </>
  );
}

function RunInfo({ agentGroupId, sessionId }: { agentGroupId: string; sessionId: string }) {
  const drawer = useFetchJson<SessionDrawerData>(sessionDrawerUrl(sessionId));
  const usage = useFetchJson<SessionUsageData>(sessionUsageUrl(sessionId));
  return (
    <AgentInfoContent
      sessionId={sessionId}
      agentGroupId={agentGroupId}
      session={drawer.data?.session ?? null}
      usage={usage.data}
      lastTurnItems={[]}
    />
  );
}

export default function AgentRunPage() {
  const { groupId = '', sessionId = '', taskId } = useParams();
  const m = useMessage();
  const narrow = useNarrowScreen();
  const navigate = useNavigate();
  const [infoOpen, setInfoOpen] = useInfoPanelOpen();
  const runs = useAgentRuns(groupId);
  const id = taskId ? `${sessionId}/${taskId}` : sessionId;
  const index = runs.rows.findIndex((row) => row.id === id);
  const row = index >= 0 ? runs.rows[index] : null;
  const later = index > 0 ? runs.rows[index - 1] : null;
  const earlier = index >= 0 ? (runs.rows[index + 1] ?? null) : null;
  const pagesRead = useMemo(() => Math.ceil(runs.rows.length / 50), [runs.rows.length]);

  useEffect(() => {
    if (row || runs.loading || runs.loadingEarlier || runs.earlierError || !runs.data?.nextBefore) return;
    if (pagesRead >= MAX_PAGES) return;
    void runs.loadEarlier();
  }, [pagesRead, row, runs]);
  useEffect(() => {
    if (row && !earlier && runs.data?.nextBefore && !runs.loadingEarlier && !runs.earlierError) void runs.loadEarlier();
  }, [earlier, row, runs]);

  const go = (target: AgentRunRow | null) => {
    if (target) void navigate(agentRunPath(groupId, target.sessionId, target.taskId));
  };
  const status = row ? runStatus(row, m) : null;
  const searching =
    !row && (runs.loading || runs.loadingEarlier || Boolean(runs.data?.nextBefore && pagesRead < MAX_PAGES));

  return (
    <div className="flex min-h-0 min-w-0 flex-1 md:h-full" data-agent-run={id}>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col md:h-full">
        <AgentPageHeader
          above={<BackLine to={agentRunsPath(groupId)}>{m({ key: 'agents.runs.title', params: {} })}</BackLine>}
          title={
            row
              ? row.soul?.sources[0]
                ? wakeSourceText(row.soul.sources[0].source, m)
                : runTitle(row, m)
              : m({ key: 'agents.runs.title', params: {} })
          }
          note={
            row
              ? m({
                  key: 'agents.run.titleMeta',
                  params: { when: dayAndClock(row.startedAt, m) ?? row.startedAt, kind: runKindText(row, m) },
                })
              : null
          }
          narrowBack={agentRunsPath(groupId)}
          status={row && status ? <HeaderStatus tone={status.tone}>{summaryText(row, m)}</HeaderStatus> : null}
          actions={
            <div className="flex gap-[4px] max-md:hidden">
              <Button disabled={!earlier} onClick={() => go(earlier)} className="!px-[10px]" data-run-previous>
                <ChevronLeft size={12} strokeWidth={2.4} aria-hidden className="text-text-secondary" />
                {m({ key: 'agents.run.previous', params: {} })}
              </Button>
              <Button disabled={!later} onClick={() => go(later)} className="!px-[10px]" data-run-next>
                {m({ key: 'agents.run.next', params: {} })}
                <ChevronRight size={12} strokeWidth={2.4} aria-hidden className="text-text-secondary" />
              </Button>
            </div>
          }
          info={<InfoToggle open={infoOpen} onToggle={() => setInfoOpen(!infoOpen)} />}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-[20px] px-[16px] pb-[24px] pt-[16px] md:min-h-0 md:overflow-y-auto md:px-[48px] md:pb-[28px] md:pt-[24px]">
          {row ? (
            <RunReader key={id} agentGroupId={groupId} row={row} />
          ) : runs.error ? (
            <Notice
              tone="error"
              title={m({ key: 'agents.runs.loadFailed', params: {} })}
              action={
                <Button size="sm" onClick={() => void runs.refresh()}>
                  {m({ key: 'agents.retry', params: {} })}
                </Button>
              }
            />
          ) : searching ? (
            <Skeleton label={m({ key: 'agents.runs.loading', params: {} })} />
          ) : (
            <Notice tone="neutral">
              {m({ key: 'agents.run.notFound', params: { days: runs.data?.windowDays ?? 30 } })}
            </Notice>
          )}
        </div>
      </section>
      <AgentInfoPanel open={infoOpen} narrow={narrow} onClose={() => setInfoOpen(false)}>
        <RunInfo agentGroupId={groupId} sessionId={sessionId} />
      </AgentInfoPanel>
    </div>
  );
}
