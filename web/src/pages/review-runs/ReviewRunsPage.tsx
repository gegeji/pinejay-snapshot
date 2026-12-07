import { Link } from 'react-router-dom';
import { useState } from 'react';

import { Button } from '../../components/ui/Button';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { Panel, PanelHeader, PANEL_ROW, PanelSection } from '../../components/ui/Panel';
import { StatusDot } from '../../components/ui/StatusDot';
import { TextLink } from '../../components/ui/TextLink';
import { useFetchJson } from '../../hooks/useFetchJson';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { message } from '../../../../src/shared/i18n/messages';
import { REVIEW_RUNS_API, RunStatus, reviewRunPath, shortDateTime } from './shared';
import type { ReviewRunSummary, ReviewRunsResponse } from './types';

const DAYS = 30;
const NARROW_VISIBLE = 6;
const COLUMNS = 'grid grid-cols-[96px_104px_104px_48px_48px_48px_48px_minmax(0,1fr)_56px] items-center gap-[16px]';
const NUM = 'text-right tabular-nums text-text-secondary';

function cells(run: ReviewRunSummary) {
  const failed = run.status === 'prepare_failed';
  const recordless = failed || run.status === 'incomplete' || run.status === 'running';
  const show = (value: number | null, hidden: boolean) => (hidden || value === null ? null : value);
  return {
    threads:
      failed || run.sessionThreads === null || run.threadsRead === null
        ? null
        : { read: run.threadsRead, total: run.sessionThreads },
    candidates: show(run.candidates, recordless),
    submitted: show(run.submitted, recordless && run.submitted === 0),
    pushed: show(run.pushed, recordless && run.pushed === 0),
    answered: show(run.answered, run.pushed === 0),
  };
}

function Cell({ value, strong = false }: { value: number | string | null; strong?: boolean }) {
  return (
    <span className={cn(NUM, value !== null && strong && 'font-semibold text-text')}>
      {value === null ? '—' : value}
    </span>
  );
}

function conclusionOf(m: ReturnType<typeof useMessage>, run: ReviewRunSummary): string | null {
  if (run.status === 'incomplete') return m(message('reviewRuns.incompleteConclusion', { n: run.threadsRead ?? 0 }));
  if (run.status === 'prepare_failed') return run.incompleteReason;
  return run.conclusion;
}

function NarrowRun({ run }: { run: ReviewRunSummary }) {
  const m = useMessage();
  const c = cells(run);
  const sep = m(message('reviewRuns.separator', {}));
  const meta = [
    c.threads ? m(message('reviewRuns.narrow.read', c.threads)) : null,
    c.candidates !== null ? m(message('reviewRuns.narrow.candidates', { n: c.candidates })) : null,
    c.submitted !== null ? m(message('reviewRuns.narrow.submitted', { n: c.submitted })) : null,
    c.pushed !== null ? m(message('reviewRuns.narrow.pushed', { n: c.pushed })) : null,
    c.answered !== null ? m(message('reviewRuns.narrow.answered', { n: c.answered })) : null,
  ].filter((part): part is string => part !== null);
  const conclusion =
    conclusionOf(m, run) ?? (run.status === 'running' ? m(message('reviewRuns.runningNote', {})) : null);
  return (
    <Link
      to={reviewRunPath(run.runId)}
      data-run={run.runId}
      className={cn('focus-ring flex flex-col gap-[2px] px-[16px] py-[12px] outline-none', PANEL_ROW)}
    >
      <span className="flex items-baseline justify-between gap-[12px] text-row text-text">
        <span className="tabular-nums">{shortDateTime(run.startedAt)}</span>
        <RunStatus status={run.status} m={m} />
      </span>
      {conclusion ? <span className="text-row text-text">{conclusion}</span> : null}
      {meta.length > 0 ? <span className="text-meta text-text-secondary">{meta.join(sep)}</span> : null}
    </Link>
  );
}

export default function ReviewRunsPage() {
  const m = useMessage();
  const narrow = useNarrowScreen();
  const [all, setAll] = useState(false);
  const result = useFetchJson<ReviewRunsResponse>(`${REVIEW_RUNS_API}?days=${DAYS}`);
  const data = result.data;
  const runs = data?.runs ?? [];
  const visible = narrow && !all ? runs.slice(0, NARROW_VISIBLE) : runs;

  return (
    <PageScaffold className="h-full">
      <PageHeader
        eyebrow={m(message('shell.nav.other', {}))}
        title={m(message('reviewRuns.title', {}))}
        note={
          data ? (
            <span className="flex flex-wrap items-baseline gap-x-[24px] gap-y-[4px] text-text-secondary">
              <span>{m(message('reviewRuns.summary.runs', { days: data.days, n: data.summary.runs }))}</span>
              <span>{m(message('reviewRuns.summary.pushed', { n: data.summary.pushed }))}</span>
              <span>{m(message('reviewRuns.summary.answered', { n: data.summary.answered }))}</span>
              {data.summary.incomplete > 0 ? (
                <StatusDot tone="warning" className="text-row">
                  {m(message('reviewRuns.summary.incomplete', { n: data.summary.incomplete }))}
                </StatusDot>
              ) : null}
            </span>
          ) : undefined
        }
        actions={<Button onClick={() => void result.refresh()}>{m(message('reviewRuns.refresh', {}))}</Button>}
      />
      <PageBody className="flex flex-col gap-[16px]">
        {data === null && result.loading ? (
          <p className="text-row text-text-muted">{m(message('reviewRuns.loading', {}))}</p>
        ) : data === null ? (
          <div className="flex flex-col items-start gap-[8px] text-row">
            <p className="text-text">{m(message('reviewRuns.loadFailed', {}))}</p>
            <TextLink intent="action" onClick={() => void result.refresh()}>
              {m(message('reviewRuns.retry', {}))}
            </TextLink>
            {result.error ? <p className="font-mono text-meta text-text-muted">{result.error.message}</p> : null}
          </div>
        ) : (
          <PanelSection title={m(message('reviewRuns.section', {}))} count={runs.length}>
            {runs.length === 0 ? (
              <p className="text-row text-text-muted">{m(message('reviewRuns.empty', { days: data.days }))}</p>
            ) : narrow ? (
              <Panel>
                {visible.map((run) => (
                  <NarrowRun key={run.runId} run={run} />
                ))}
                {!all && runs.length > NARROW_VISIBLE ? (
                  <div className="flex justify-center px-[16px] py-[10px]">
                    <TextLink intent="action" onClick={() => setAll(true)}>
                      {m(message('reviewRuns.showEarlier', { n: runs.length - NARROW_VISIBLE }))}
                    </TextLink>
                  </div>
                ) : null}
              </Panel>
            ) : (
              <Panel className="overflow-x-auto">
                <div className="min-w-[960px]">
                  <PanelHeader className={COLUMNS}>
                    <span>{m(message('reviewRuns.column.date', {}))}</span>
                    <span>{m(message('reviewRuns.column.status', {}))}</span>
                    <span className="text-right">{m(message('reviewRuns.column.threads', {}))}</span>
                    <span className="text-right">{m(message('reviewRuns.column.candidates', {}))}</span>
                    <span className="text-right">{m(message('reviewRuns.column.submitted', {}))}</span>
                    <span className="text-right">{m(message('reviewRuns.column.pushed', {}))}</span>
                    <span className="text-right">{m(message('reviewRuns.column.answered', {}))}</span>
                    <span>{m(message('reviewRuns.column.conclusion', {}))}</span>
                    <span className="text-right">{m(message('reviewRuns.column.trail', {}))}</span>
                  </PanelHeader>
                  {runs.map((run) => {
                    const c = cells(run);
                    return (
                      <div
                        key={run.runId}
                        data-run={run.runId}
                        className={cn(COLUMNS, 'px-[16px] py-[10px] text-row', PANEL_ROW)}
                      >
                        <span className="tabular-nums text-text-secondary">{shortDateTime(run.startedAt)}</span>
                        <span>
                          <RunStatus status={run.status} m={m} />
                        </span>
                        <Cell value={c.threads ? `${c.threads.read} / ${c.threads.total}` : null} />
                        <Cell value={c.candidates} />
                        <Cell value={c.submitted} />
                        <Cell value={c.pushed} strong />
                        <Cell value={c.answered} />
                        <span className={cn('min-w-0', run.status === 'pushed' ? 'text-text' : 'text-text-secondary')}>
                          {conclusionOf(m, run) ?? '—'}
                        </span>
                        <span className="flex justify-end text-meta">
                          <TextLink intent="inline" to={reviewRunPath(run.runId)}>
                            {m(message('reviewRuns.view', {}))}
                          </TextLink>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </Panel>
            )}
          </PanelSection>
        )}
      </PageBody>
    </PageScaffold>
  );
}
