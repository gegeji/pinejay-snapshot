import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMessage } from '../../i18n';
import { useSnapshotV2 } from '../../hooks/useSnapshotV2';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { agentRunPath, agentsPath } from '../../lib/links';
import { sessionFailure } from '../../lib/apiError';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { cn } from '../../lib/cn';
import { Segment } from '../../components/ui/Segment';
import { FilterSelect } from '../../components/ui/FilterSelect';
import { Notice, Skeleton, EmptyState } from '../../components/ui/Notice';
import { Button } from '../../components/ui/Button';
import { textLinkClass } from '../../components/ui/TextLink';
import type {
  AgentRunRow,
  AgentRunSegment,
  AgentRunsResponse,
} from '../../../../src/shared/contracts/shared/agent-runs-wire';
import { AgentInfoContent, AgentInfoPanel, useInfoPanelOpen } from './AgentInfoPanel';
import { AgentPageHeader, HeaderStatus, InfoToggle, ToneDot } from './AgentPageHeader';
import { dayAndClock, durationText } from './agentsFormat';
import { costText } from './agentsCost';
import { useAgentRuns } from './useAgentRuns';
import { judgementText, readText, runKindText, runStatus, runTitle, wakeDetailText, wakeSourceText } from './runWords';

type MessageRenderer = ReturnType<typeof useMessage>;

const NO_VALUE = '—';
const TABLE_ROW = 'relative flex items-center border-b border-border px-[12px] transition-colors hover:bg-hover';
const HEAD_CELL = 'shrink-0 text-[13px] leading-[18px] text-text-muted';
const CELL = 'shrink-0 text-[13px] leading-[18px]';
const NUMBER = 'text-right tabular-nums text-text-secondary';

export function isSoulRuns(data: AgentRunsResponse | null): boolean {
  return Boolean(data?.soulQuota) || Boolean(data?.rows.some((row) => row.soul));
}

function RowLink({ row, agentGroupId, label }: { row: AgentRunRow; agentGroupId: string; label: string }) {
  return (
    <Link
      to={agentRunPath(agentGroupId, row.sessionId, row.taskId)}
      aria-label={label}
      className="focus-ring absolute inset-0 rounded-xs outline-none"
    />
  );
}

function costOf(row: AgentRunRow, m: MessageRenderer): string {
  return costText(row.costUsd, row.costEstimated, m) ?? NO_VALUE;
}

function RunsTable({ rows, agentGroupId }: { rows: AgentRunRow[]; agentGroupId: string }) {
  const m = useMessage();
  return (
    <div role="table" className="flex flex-col px-[32px]" data-agent-runs-table>
      <div role="row" className="flex h-[32px] items-center gap-[16px] border-b border-border px-[12px]">
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[140px]')}>
          {m({ key: 'agents.runs.col.start', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'min-w-0 flex-1')}>
          {m({ key: 'agents.runs.col.source', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[150px]')}>
          {m({ key: 'agents.runs.col.result', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[64px] text-right')}>
          {m({ key: 'agents.runs.col.turns', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[96px] text-right')}>
          {m({ key: 'agents.runs.col.duration', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[80px] text-right')}>
          {m({ key: 'agents.runs.col.cost', params: {} })}
        </span>
      </div>
      {rows.map((row) => {
        const status = runStatus(row, m);
        const title = runTitle(row, m);
        return (
          <div role="row" key={row.id} data-run-row={row.id} className={cn(TABLE_ROW, 'h-[40px] gap-[16px]')}>
            <RowLink row={row} agentGroupId={agentGroupId} label={title} />
            <span role="cell" className={cn(CELL, 'w-[140px] tabular-nums text-text')}>
              {dayAndClock(row.startedAt, m)}
            </span>
            <span role="cell" className="flex min-w-0 flex-1 items-baseline gap-[8px]">
              <span className="min-w-0 truncate text-[13px] leading-[18px] text-text">{title}</span>
              <span className="shrink-0 text-[12px] leading-[16px] text-text-muted">{runKindText(row, m)}</span>
            </span>
            <span
              role="cell"
              className="flex w-[150px] shrink-0 items-center gap-[6px]"
              title={status.detail ?? undefined}
            >
              <ToneDot tone={status.tone} />
              <span className="shrink-0 text-[13px] leading-[18px] text-text">{status.word}</span>
              {status.detail ? (
                <span className="min-w-0 truncate text-[12px] leading-[16px] text-text-muted">{status.detail}</span>
              ) : null}
            </span>
            <span role="cell" className={cn(CELL, NUMBER, 'w-[64px]')}>
              {row.turns}
            </span>
            <span role="cell" className={cn(CELL, NUMBER, 'w-[96px]')}>
              {durationText(row.durationMs, m) ?? NO_VALUE}
            </span>
            <span role="cell" className={cn(CELL, NUMBER, 'w-[80px]')}>
              {costOf(row, m)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function SoulRunsTable({ rows, agentGroupId }: { rows: AgentRunRow[]; agentGroupId: string }) {
  const m = useMessage();
  return (
    <div role="table" className="flex flex-col px-[32px]" data-agent-runs-table="soul">
      <div role="row" className="flex h-[32px] items-center gap-[14px] border-b border-border px-[12px]">
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[96px]')}>
          {m({ key: 'agents.runs.col.start', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[150px]')}>
          {m({ key: 'agents.runs.col.wakeReason', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[210px]')}>
          {m({ key: 'agents.runs.col.read', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'min-w-0 flex-1')}>
          {m({ key: 'agents.runs.col.judgement', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[64px] text-right')}>
          {m({ key: 'agents.runs.col.duration', params: {} })}
        </span>
        <span role="columnheader" className={cn(HEAD_CELL, 'w-[56px] text-right')}>
          {m({ key: 'agents.runs.col.cost', params: {} })}
        </span>
      </div>
      {rows.map((row) => {
        const sources = row.soul?.sources ?? [];
        const judgement = judgementText(row, m);
        return (
          <div
            role="row"
            key={row.id}
            data-run-row={row.id}
            className={cn(TABLE_ROW, 'min-h-[52px] gap-[14px] py-[6px]')}
          >
            <RowLink row={row} agentGroupId={agentGroupId} label={dayAndClock(row.startedAt, m) ?? row.id} />
            <span role="cell" className={cn(CELL, 'w-[96px] tabular-nums text-text')}>
              {dayAndClock(row.startedAt, m)}
            </span>
            <span role="cell" className="flex w-[150px] shrink-0 flex-col">
              {sources.length > 0 ? (
                sources.map((entry) => (
                  <span key={entry.source} className="flex flex-col">
                    <span className="text-[13px] leading-[18px] text-text">{wakeSourceText(entry.source, m)}</span>
                    <span className="text-[12px] leading-[16px] text-text-muted">{wakeDetailText(entry, m)}</span>
                  </span>
                ))
              ) : (
                <span className="flex flex-col">
                  <span className="truncate text-[13px] leading-[18px] text-text">{runTitle(row, m)}</span>
                  <span className="text-[12px] leading-[16px] text-text-muted">{runKindText(row, m)}</span>
                </span>
              )}
            </span>
            <span role="cell" className={cn(CELL, 'w-[210px] text-text-secondary')}>
              {readText(row.soul?.judgement?.read, m) ?? NO_VALUE}
            </span>
            <span role="cell" className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-center gap-[6px]">
                <ToneDot tone={judgement.tone} />
                <span className="text-[13px] leading-[18px] text-text">{judgement.word}</span>
              </span>
              {judgement.reason ? (
                <span className="pl-[14px] text-[12px] leading-[16px] text-text-muted">{judgement.reason}</span>
              ) : null}
            </span>
            <span role="cell" className={cn(CELL, NUMBER, 'w-[64px]')}>
              {durationText(row.durationMs, m) ?? NO_VALUE}
            </span>
            <span role="cell" className={cn(CELL, NUMBER, 'w-[56px]')}>
              {costOf(row, m)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function RunCards({ rows, agentGroupId, soul }: { rows: AgentRunRow[]; agentGroupId: string; soul: boolean }) {
  const m = useMessage();
  return (
    <ul className="flex flex-col" data-agent-run-cards>
      {rows.map((row) => {
        const status = soul ? judgementText(row, m) : runStatus(row, m);
        const first = soul && row.soul?.sources[0] ? wakeSourceText(row.soul.sources[0].source, m) : runTitle(row, m);
        const second = soul ? (readText(row.soul?.judgement?.read, m) ?? null) : runKindText(row, m);
        return (
          <li
            key={row.id}
            data-run-row={row.id}
            className="relative flex flex-col gap-[4px] border-b border-border px-[16px] py-[12px]"
          >
            <RowLink row={row} agentGroupId={agentGroupId} label={first} />
            <div className="flex items-center gap-[8px]">
              <span className="min-w-0 flex-1 truncate text-[15px] leading-[22px] text-text">{first}</span>
              <ToneDot tone={status.tone} />
              <span className="shrink-0 text-[13px] leading-[18px] text-text-secondary">{status.word}</span>
            </div>
            <div className="flex flex-wrap gap-x-[12px] text-[12px] leading-[16px] tabular-nums text-text-muted">
              <span>{dayAndClock(row.startedAt, m)}</span>
              {second ? <span>{second}</span> : null}
              <span>{durationText(row.durationMs, m) ?? NO_VALUE}</span>
              <span>{costOf(row, m)}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function SegmentLabel({ word, count }: { word: string; count: number | undefined }) {
  return (
    <span className="inline-flex items-center gap-[6px]">
      <span>{word}</span>
      {typeof count === 'number' ? (
        <span className="text-[12px] font-normal leading-[16px] text-text-muted">{count}</span>
      ) : null}
    </span>
  );
}

const NORMAL_SEGMENTS: AgentRunSegment[] = ['all', 'failed', 'running'];
const SOUL_SEGMENTS: AgentRunSegment[] = ['all', 'sent', 'not-sent', 'failed'];
const SEGMENT_KEYS = {
  all: 'agents.runs.segment.all',
  failed: 'agents.runs.segment.failed',
  running: 'agents.runs.segment.running',
  sent: 'agents.runs.segment.sent',
  'not-sent': 'agents.runs.segment.notSent',
} as const;

export default function AgentRunsPage() {
  const { groupId = '' } = useParams();
  return <AgentRunsFor key={groupId} groupId={groupId} />;
}

function AgentRunsFor({ groupId }: { groupId: string }) {
  const m = useMessage();
  const narrow = useNarrowScreen();
  const snapshot = useSnapshotV2();
  const [segment, setSegment] = useState<AgentRunSegment>('all');
  const [source, setSource] = useState('');
  const [infoOpen, setInfoOpen] = useInfoPanelOpen();
  const runs = useAgentRuns(groupId, segment, source);
  const data = runs.data;
  const soul = isSoulRuns(data);
  const group = snapshot.data?.entities.agentGroups.find((row) => row.id === groupId);

  const total = data?.counts.all ?? 0;
  const note = data
    ? soul
      ? m({ key: 'agents.runs.windowSoul', params: { days: data.windowDays, n: total, sent: data.counts.sent ?? 0 } })
      : m({ key: 'agents.runs.window', params: { days: data.windowDays, n: total } })
    : null;
  const status = data?.soulQuota ? (
    <HeaderStatus tone="idle">
      {m({
        key: 'agents.runs.quota',
        params: { sent: data.soulQuota.sentToday, left: Math.max(0, data.soulQuota.limit - data.soulQuota.sentToday) },
      })}
    </HeaderStatus>
  ) : data?.nextScheduled ? (
    <HeaderStatus tone="idle">
      {data.nextScheduled.title
        ? m({
            key: 'agents.runs.next',
            params: {
              when: dayAndClock(data.nextScheduled.at, m) ?? data.nextScheduled.at,
              title: data.nextScheduled.title,
            },
          })
        : m({
            key: 'agents.runs.nextUntitled',
            params: { when: dayAndClock(data.nextScheduled.at, m) ?? data.nextScheduled.at },
          })}
    </HeaderStatus>
  ) : null;

  const segments = (soul ? SOUL_SEGMENTS : NORMAL_SEGMENTS).map((value) => ({
    value,
    label: <SegmentLabel word={m({ key: SEGMENT_KEYS[value], params: {} })} count={data?.counts[value]} />,
  }));
  const sourceOptions = [
    { value: '', label: m({ key: 'agents.runs.sourceAll', params: {} }) },
    ...(data?.sources ?? []).map((entry) => ({
      value: entry.key,
      label: soul ? wakeSourceText(entry.key, m) : entry.label || entry.key,
    })),
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 md:h-full" data-agent-runs>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col md:h-full">
        <AgentPageHeader
          above={group?.name ?? groupId}
          title={m({ key: 'agents.runs.title', params: {} })}
          note={note}
          narrowBack={agentsPath()}
          status={status}
          info={<InfoToggle open={infoOpen} onToggle={() => setInfoOpen(!infoOpen)} />}
        />
        <div className="flex min-w-0 flex-1 flex-col md:min-h-0 md:overflow-y-auto">
          <div className="flex flex-col gap-[8px] px-[16px] pb-[12px] pt-[12px] md:flex-row md:items-center md:gap-[12px] md:px-[32px] md:pt-[16px]">
            <Segment
              value={segment}
              options={segments}
              onChange={(value) => setSegment(value)}
              size="compact"
              className="max-md:flex max-md:w-full max-md:[&>button]:flex-1"
            />
            <FilterSelect
              label={m({ key: soul ? 'agents.runs.wakeReasonLabel' : 'agents.runs.sourceLabel', params: {} })}
              value={source}
              options={sourceOptions}
              onChange={setSource}
              className="max-md:w-full"
            />
          </div>
          {data && data.readErrors.length > 0 ? (
            <Notice tone="warn" className="mx-[16px] mb-[8px] md:mx-[32px]" data-runs-read-errors="">
              {m({
                key: 'agents.runs.partial',
                params: {
                  sources: data.readErrors
                    .map((error) => error.source)
                    .join(m({ key: 'agents.listSeparator', params: {} })),
                },
              })}
            </Notice>
          ) : null}
          {runs.loading && !data ? (
            <Skeleton label={m({ key: 'agents.runs.loading', params: {} })} className="px-[16px] md:px-[32px]" />
          ) : runs.error && !data ? (
            <div className="px-[16px] md:px-[32px]">
              <Notice
                tone="error"
                title={m({ key: 'agents.runs.loadFailed', params: {} })}
                action={
                  <Button size="sm" onClick={() => void runs.refresh()}>
                    {m({ key: 'agents.retry', params: {} })}
                  </Button>
                }
              >
                {m(sessionFailure(runs.error, productFailure('session_read_failed', {})).message)}
              </Notice>
            </div>
          ) : runs.rows.length === 0 ? (
            <EmptyState
              title={
                segment === 'all' && !source
                  ? m({ key: 'agents.runs.empty', params: { days: data?.windowDays ?? 30 } })
                  : m({ key: 'agents.runs.emptyFiltered', params: {} })
              }
            />
          ) : narrow ? (
            <RunCards rows={runs.rows} agentGroupId={groupId} soul={soul} />
          ) : soul ? (
            <SoulRunsTable rows={runs.rows} agentGroupId={groupId} />
          ) : (
            <RunsTable rows={runs.rows} agentGroupId={groupId} />
          )}
          {data?.nextBefore ? (
            <div className="px-[16px] py-[12px] md:px-[44px]">
              <button
                type="button"
                onClick={() => void runs.loadEarlier()}
                disabled={runs.loadingEarlier}
                className={textLinkClass('action', 'text-[13px] leading-[18px]')}
                data-runs-load-earlier
              >
                {data.remaining > 0
                  ? m({ key: 'agents.runs.loadEarlier', params: { n: data.remaining } })
                  : m({ key: 'agents.runs.loadEarlierUnknown', params: {} })}
              </button>
              {runs.earlierError ? (
                <p className="pt-[4px] text-meta text-danger-text">
                  {m({ key: 'agents.runs.loadEarlierFailed', params: {} })}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
      <AgentInfoPanel open={infoOpen} narrow={narrow} onClose={() => setInfoOpen(false)}>
        <AgentInfoContent sessionId={null} agentGroupId={groupId} session={null} usage={null} lastTurnItems={[]} />
      </AgentInfoPanel>
    </div>
  );
}
