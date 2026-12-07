import { BackLink } from '../../components/ui/BackLink';
import { useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';

import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { Notice } from '../../components/ui/Notice';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { Panel, PanelHeader, PANEL_ROW, PanelSection } from '../../components/ui/Panel';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { Timeline, type TimelineEntry } from '../../components/ui/Timeline';
import { TextLink } from '../../components/ui/TextLink';
import { useFetchJson } from '../../hooks/useFetchJson';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import {
  CHIP,
  REVIEW_RUNS_API,
  REVIEW_RUNS_ROUTE,
  RunStatus,
  clock,
  durationMessage,
  fullDate,
  monthDay,
  shortDateTime,
} from './shared';
import type { ReviewCandidate, ReviewItemView, ReviewReadView, ReviewRunDetail } from './types';

type M = (ref: MessageRef) => string;

const ANSWERED = new Set(['useful', 'wrong', 'fixed', 'dismissed']);
const SHOWN_READS = 3;

function threadLink(threadId: string): string {
  return `nowledgemem://thread/${encodeURIComponent(threadId)}`;
}

function spans(evidence: ReviewItemView['evidence']): { threads: number; dates: number } {
  const session = evidence.filter((e) => e.threadId !== null);
  return {
    threads: new Set(session.map((e) => e.threadId)).size,
    dates: new Set(session.map((e) => (e.at ?? '').slice(0, 10)).filter(Boolean)).size,
  };
}

function KindChip({ item, m }: { item: Pick<ReviewItemView, 'kind' | 'attribution'>; m: M }) {
  return (
    <span className="flex flex-wrap items-center gap-[8px]">
      <span className={cn(CHIP, 'bg-tag text-text-secondary')}>{m(message(`reviewRun.kind.${item.kind}`, {}))}</span>
      {item.attribution ? (
        <span className="text-meta text-text-secondary">
          {m(
            message('reviewRun.attribution', {
              attribution: m(message(`reviewRun.attributions.${item.attribution}`, {})),
            }),
          )}
        </span>
      ) : null}
    </span>
  );
}

function PushedCard({ item, n, m }: { item: ReviewItemView; n: number; m: M }) {
  const span = spans(item.evidence);
  const answered = ANSWERED.has(item.status);
  return (
    <article
      data-item={item.id}
      className="flex flex-col gap-[12px] rounded-md border border-border bg-surface px-[16px] py-[14px]"
    >
      <div className="flex flex-col gap-[6px] md:flex-row md:items-start md:justify-between md:gap-[16px]">
        <div className="flex min-w-0 flex-col gap-[6px] md:flex-row md:flex-wrap md:items-center md:gap-[10px]">
          <h2 className="text-[15px] font-semibold leading-[22px] text-text">
            {m(message('reviewRun.pushedTitle', { n, title: item.title }))}
          </h2>
          <KindChip item={item} m={m} />
        </div>
        <div className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[2px] text-row text-text-secondary md:shrink-0">
          {item.status === 'undelivered' ? (
            <StatusDot tone="warning">{m(message('reviewRun.undelivered', {}))}</StatusDot>
          ) : (
            <span>
              {m(message('reviewRun.delivered', {}))}
              <span className="ml-[6px] tabular-nums">{shortDateTime(item.createdAt).slice(6)}</span>
            </span>
          )}
          {answered ? (
            <span>
              {m(
                message('reviewRun.answer', {
                  answer: m(
                    message(`reviewRun.answers.${item.status as 'useful' | 'wrong' | 'fixed' | 'dismissed'}`, {}),
                  ),
                }),
              )}
            </span>
          ) : null}
        </div>
      </div>
      <p className="text-row leading-[20px] text-text">{item.body}</p>
      {item.suggestion ? (
        <p className="flex gap-[8px] text-row">
          <span className="shrink-0 text-text-muted">{m(message('reviewRun.suggestion', {}))}</span>
          <span className="text-text-secondary">{item.suggestion}</span>
        </p>
      ) : null}
      <div className="flex flex-col gap-[8px] border-t border-border pt-[10px]">
        <div className="flex flex-col gap-[4px] text-meta md:flex-row md:items-center md:justify-between md:gap-[8px]">
          <div className="flex flex-wrap gap-x-[12px] text-text-muted">
            <span>{m(message('reviewRun.evidence.count', { n: item.evidence.length }))}</span>
            {span.threads > 0 ? <span>{m(message('reviewRun.evidence.threads', { n: span.threads }))}</span> : null}
            {span.dates > 0 ? <span>{m(message('reviewRun.evidence.dates', { n: span.dates }))}</span> : null}
          </div>
          {item.status !== 'rejected' ? (
            <StatusDot tone="positive">
              {item.threshold
                ? m(message('reviewRun.evidence.checked', item.threshold))
                : m(message('reviewRun.evidence.checkedQuotes', {}))}
            </StatusDot>
          ) : null}
        </div>
        {item.evidence.map((e, i) => (
          <div
            key={i}
            className="flex flex-col gap-[2px] md:grid md:grid-cols-[170px_minmax(0,1fr)_auto] md:items-baseline md:gap-[12px]"
          >
            <span className="flex min-w-0 gap-[6px] text-meta text-text-muted">
              {e.threadId ? (
                <>
                  <span className="truncate">{e.source ?? e.threadId}</span>
                  {e.at ? <span className="tabular-nums">{monthDay(e.at.slice(0, 10))}</span> : null}
                  {e.index !== null ? <span>{m(message('reviewRun.evidence.index', { n: e.index }))}</span> : null}
                </>
              ) : (
                <span>{m(message('reviewRun.evidence.bundle', {}))}</span>
              )}
            </span>
            <span className="min-w-0 text-row text-text-secondary">
              {m(message('reviewRun.evidence.quote', { text: e.quote }))}
            </span>
            {e.threadId ? (
              <span className="text-meta">
                <TextLink intent="external" href={threadLink(e.threadId)}>
                  {m(message('reviewRun.evidence.open', {}))}
                </TextLink>
              </span>
            ) : (
              <span />
            )}
          </div>
        ))}
      </div>
    </article>
  );
}

interface NotPushedRow {
  key: string;
  destination: 'rejected' | 'notSubmitted';
  kind: ReviewItemView['kind'];
  title: string;
  threads: number;
  dates: number | null;
  reason: string | null;
}

function notPushedRows(detail: ReviewRunDetail): NotPushedRow[] {
  const rejected: NotPushedRow[] = detail.items
    .filter((item) => item.status === 'rejected')
    .map((item) => ({
      key: item.id,
      destination: 'rejected',
      kind: item.kind,
      title: item.title,
      ...spans(item.evidence),
      reason: item.reason,
    }));
  const held: NotPushedRow[] = (detail.run.judgment?.candidates ?? [])
    .filter((c: ReviewCandidate) => c.outcome !== 'submitted')
    .map((c, i) => ({
      key: `candidate-${i}`,
      destination: 'notSubmitted',
      kind: c.category,
      title: c.title,
      threads: c.threads.length,
      dates: null,
      reason: c.reason,
    }));
  return [...rejected, ...held];
}

const DEST_TONE: Record<NotPushedRow['destination'], StatusTone> = { rejected: 'danger', notSubmitted: 'idle' };

function NotPushed({ rows, m }: { rows: NotPushedRow[]; m: M }) {
  const narrow = useNarrowScreen();
  const rejected = rows.filter((r) => r.destination === 'rejected').length;
  const held = rows.length - rejected;
  const sep = m(message('reviewRuns.separator', {}));
  const threadsText = (row: NotPushedRow) =>
    row.threads > 0
      ? [
          m(message('reviewRun.evidence.threads', { n: row.threads })),
          row.dates ? m(message('reviewRun.evidence.dates', { n: row.dates })) : null,
        ]
          .filter(Boolean)
          .join(sep)
      : m(message('reviewRun.evidence.noThreads', {}));
  return (
    <PanelSection
      title={m(message('reviewRun.notPushed.title', {}))}
      count={
        <span className="flex gap-[8px] font-sans text-row">
          {rejected > 0 ? <span>{m(message('reviewRun.notPushed.rejected', { n: rejected }))}</span> : null}
          {held > 0 ? <span>{m(message('reviewRun.notPushed.notSubmitted', { n: held }))}</span> : null}
        </span>
      }
    >
      {narrow ? (
        <Panel>
          {rows.map((row) => (
            <div key={row.key} className={cn('flex flex-col gap-[2px] px-[16px] py-[12px]', PANEL_ROW)}>
              <span className="text-row text-text">{row.title}</span>
              <span className="text-meta text-text-secondary">
                {[
                  m(message(`reviewRun.kind.${row.kind}`, {})),
                  threadsText(row),
                  m(message(`reviewRun.destination.${row.destination}`, {})),
                ].join(sep)}
              </span>
              {row.reason ? <span className="text-row text-text-secondary">{row.reason}</span> : null}
            </div>
          ))}
        </Panel>
      ) : (
        <Panel className="overflow-x-auto">
          <div className="min-w-[640px]">
            <PanelHeader className="grid grid-cols-[104px_96px_minmax(0,1fr)_120px_minmax(0,1.2fr)] gap-[16px]">
              <span>{m(message('reviewRun.notPushed.column.destination', {}))}</span>
              <span>{m(message('reviewRun.notPushed.column.category', {}))}</span>
              <span>{m(message('reviewRun.notPushed.column.candidate', {}))}</span>
              <span>{m(message('reviewRun.notPushed.column.threads', {}))}</span>
              <span>{m(message('reviewRun.notPushed.column.reason', {}))}</span>
            </PanelHeader>
            {rows.map((row) => (
              <div
                key={row.key}
                className={cn(
                  'grid grid-cols-[104px_96px_minmax(0,1fr)_120px_minmax(0,1.2fr)] items-baseline gap-[16px] px-[16px] py-[10px] text-row',
                  PANEL_ROW,
                )}
              >
                <StatusDot tone={DEST_TONE[row.destination]}>
                  {m(message(`reviewRun.destination.${row.destination}`, {}))}
                </StatusDot>
                <span className="text-text-secondary">{m(message(`reviewRun.kind.${row.kind}`, {}))}</span>
                <span className="text-text">{row.title}</span>
                <span className="text-text-secondary">{threadsText(row)}</span>
                <span className="text-text-secondary">{row.reason ?? '—'}</span>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </PanelSection>
  );
}

const FACTS = 'flex flex-wrap gap-x-[12px] gap-y-[2px]';
const LAYER_TITLE = 'text-row font-semibold text-text';

function inputLayer(detail: ReviewRunDetail, m: M): TimelineEntry {
  const { run } = detail;
  const input = run.input;
  const sep = m(message('reviewRun.listSeparator', {}));
  const missing = input?.sections.filter((s) => s.state === 'omission').map((s) => s.name) ?? [];
  const errors = input?.sections.filter((s) => s.state === 'error').map((s) => s.name) ?? [];
  const facts = input
    ? [
        m(message('reviewRun.input.sessions', { n: input.counts.session_threads })),
        m(message('reviewRun.input.chronicleStatements', { n: input.counts.chronicle_statements })),
        m(message('reviewRun.input.chronicleOccurrences', { n: input.counts.chronicle_occurrences })),
        m(message('reviewRun.input.feed', { n: input.counts.feed_briefings })),
        m(message('reviewRun.input.gamma', { n: input.gammaSources })),
        m(message('reviewRun.input.ledger', { n: input.counts.review_items })),
        missing.length > 0 ? m(message('reviewRun.input.missing', { sections: missing.join(sep) })) : null,
      ].filter((part): part is string => part !== null)
    : [];
  return {
    id: 'input',
    tone: run.status === 'prepare_failed' ? 'danger' : 'positive',
    event: <span className={LAYER_TITLE}>{m(message('reviewRun.layer.input', {}))}</span>,
    detail: (
      <div data-layer="input" className="flex flex-col gap-[4px]">
        {facts.length > 0 ? <p>{facts.join(m(message('reviewRuns.separator', {})))}</p> : null}
        {errors.length > 0 ? (
          <p className="text-danger-text">{m(message('reviewRun.input.errors', { sections: errors.join(sep) }))}</p>
        ) : null}
        {input?.digestMissing ? (
          <StatusDot tone="warning">
            {m(message('reviewRun.input.digestMissing', { reason: input.digestMissing }))}
          </StatusDot>
        ) : null}
        {run.bundleSha256 ? (
          <p className="font-mono text-text-muted">
            {m(
              message('reviewRun.input.bundleHash', {
                hash: `${run.bundleSha256.slice(0, 4)}…${run.bundleSha256.slice(-4)}`,
              }),
            )}
          </p>
        ) : null}
        {run.status === 'prepare_failed' ? (
          <p className="text-danger-text">
            {m(message('reviewRun.input.prepareFailed', { reason: run.incompleteReason ?? '' }))}
          </p>
        ) : null}
      </div>
    ),
    time: clock(run.startedAt),
  };
}

function readTarget(read: ReviewReadView, m: M): string {
  if (read.tool === 'review_bundle_section') return read.target ?? m(message('reviewRun.reads.contents', {}));
  const target = read.target ?? (typeof read.params.thread_id === 'string' ? read.params.thread_id : '');
  const from = read.params.from_index;
  const to = read.params.to_index;
  if (typeof from !== 'number' && typeof to !== 'number') return target;
  return `${target} #${typeof from === 'number' ? from : ''}–#${typeof to === 'number' ? to : ''}`;
}

function ReadRow({ read, m }: { read: ReviewReadView; m: M }) {
  return (
    <div data-read={read.tool} className="flex items-baseline gap-[8px]">
      <StatusDot tone={read.error ? 'danger' : read.truncated ? 'warning' : 'positive'} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-mono text-text">{readTarget(read, m)}</span>
      <span
        title={read.error ?? undefined}
        className={cn(
          'flex shrink-0 gap-[6px] tabular-nums',
          read.error ? 'text-danger-text' : read.truncated ? 'text-warning-text' : 'text-text-muted',
        )}
      >
        {read.error ? (
          <span>{m(message('reviewRun.reads.failed', {}))}</span>
        ) : (
          <>
            <span>{m(message('reviewRun.reads.rows', { n: read.rows }))}</span>
            {read.truncated ? <span>{m(message('reviewRun.reads.cut', {}))}</span> : null}
          </>
        )}
      </span>
      <span className="w-[56px] shrink-0 text-right font-mono text-text-muted">{clock(read.at)}</span>
    </div>
  );
}

function ReadsDetail({ reads, m }: { reads: ReviewReadView[]; m: M }) {
  const [all, setAll] = useState(false);
  const threads = new Set(reads.filter((r) => r.tool === 'review_thread_messages' && !r.error).map((r) => r.threadId))
    .size;
  const sections = new Set(
    reads.filter((r) => r.tool === 'review_bundle_section' && !r.error && r.target).map((r) => r.target),
  ).size;
  const truncated = reads.filter((r) => r.truncated).length;
  const shown = all ? reads : reads.slice(0, SHOWN_READS);
  const sep = m(message('reviewRuns.separator', {}));
  return (
    <div data-layer="reads" className="flex flex-col gap-[6px]">
      <p>
        {[
          m(message('reviewRun.reads.threads', { n: threads })),
          m(message('reviewRun.reads.sections', { n: sections })),
          truncated > 0 ? m(message('reviewRun.reads.truncated', { n: truncated })) : null,
        ]
          .filter(Boolean)
          .join(sep)}
      </p>
      <div className="flex flex-col gap-[4px]">
        {shown.map((read, i) => (
          <ReadRow key={i} read={read} m={m} />
        ))}
      </div>
      {reads.length > SHOWN_READS ? (
        <DisclosureToggle expanded={all} onToggle={() => setAll(!all)} className="text-row">
          {all ? m(message('reviewRun.reads.collapse', {})) : m(message('reviewRun.reads.expand', { n: reads.length }))}
        </DisclosureToggle>
      ) : null}
    </div>
  );
}

function readsLayer(detail: ReviewRunDetail, m: M): TimelineEntry {
  const reads = detail.reads;
  return {
    id: 'reads',
    tone: 'positive',
    event: (
      <span className={LAYER_TITLE}>
        {reads.length === 0
          ? m(message('reviewRun.layer.reads', {}))
          : m(message('reviewRun.layer.readsCount', { n: reads.length }))}
      </span>
    ),
    detail:
      reads.length === 0 ? (
        <p data-layer="reads">{m(message('reviewRun.reads.none', {}))}</p>
      ) : (
        <ReadsDetail reads={reads} m={m} />
      ),
    time: reads[0] ? clock(reads[0].at) : '',
  };
}

function judgmentLayer(detail: ReviewRunDetail, m: M): TimelineEntry {
  const { run } = detail;
  const title = <span className={LAYER_TITLE}>{m(message('reviewRun.layer.judgment', {}))}</span>;
  if (!run.judgment) {
    return {
      id: 'judgment',
      tone: 'warning',
      event: title,
      detail: (
        <div data-layer="judgment">
          <Notice tone="warn">{m(message('reviewRun.judgment.missing', {}))}</Notice>
        </div>
      ),
      time: run.settledAt ? clock(run.settledAt) : '',
    };
  }
  const candidates = run.judgment.candidates;
  const count = (outcome: ReviewCandidate['outcome']) => candidates.filter((c) => c.outcome === outcome).length;
  const parts = [
    count('submitted') > 0 ? m(message('reviewRun.judgment.submitted', { n: count('submitted') })) : null,
    count('insufficient_evidence') > 0
      ? m(message('reviewRun.judgment.insufficient', { n: count('insufficient_evidence') }))
      : null,
    count('already_in_ledger') > 0
      ? m(message('reviewRun.judgment.inLedger', { n: count('already_in_ledger') }))
      : null,
    count('silent') > 0 ? m(message('reviewRun.judgment.silent', { n: count('silent') })) : null,
  ].filter((part): part is string => part !== null);
  const cited = new Set(candidates.flatMap((c) => c.threads)).size;
  return {
    id: 'judgment',
    tone: 'positive',
    event: title,
    detail: (
      <div data-layer="judgment" className="flex flex-col gap-[2px]">
        <p>
          {candidates.length === 0
            ? m(message('reviewRun.judgment.none', {}))
            : m(
                message('reviewRun.judgment.sentence', {
                  head: m(message('reviewRun.judgment.candidates', { n: candidates.length })),
                  parts: parts.join(m(message('reviewRun.judgment.partSeparator', {}))),
                }),
              )}
        </p>
        {cited > 0 ? <p>{m(message('reviewRun.judgment.cited', { n: cited }))}</p> : null}
      </div>
    ),
    time: run.submittedAt ? clock(run.submittedAt) : '',
  };
}

function resultLayer(detail: ReviewRunDetail, m: M): TimelineEntry {
  const { run, items } = detail;
  const pushed = items.filter((i) => i.status !== 'rejected' && i.status !== 'undelivered').length;
  const rejected = items.filter((i) => i.status === 'rejected').length;
  const undelivered = items.filter((i) => i.status === 'undelivered').length;
  const answers = [...new Set(items.filter((i) => ANSWERED.has(i.status)).map((i) => i.status))];
  const answered = items.filter((i) => ANSWERED.has(i.status)).length;
  const last = items.length > 0 ? items[items.length - 1].createdAt : run.settledAt;
  const sep = m(message('reviewRuns.separator', {}));
  const facts = [
    items.length === 0 ? m(message('reviewRun.result.none', {})) : null,
    pushed > 0 ? m(message('reviewRun.result.pushed', { n: pushed })) : null,
    rejected > 0 ? m(message('reviewRun.result.rejected', { n: rejected })) : null,
    undelivered > 0 ? m(message('reviewRun.result.undelivered', { n: undelivered })) : null,
    answered > 0
      ? m(
          message('reviewRun.result.answered', {
            n: answered,
            answers: answers
              .map((a) => m(message(`reviewRun.answers.${a as 'useful' | 'wrong' | 'fixed' | 'dismissed'}`, {})))
              .join(m(message('reviewRun.listSeparator', {}))),
          }),
        )
      : null,
    !run.legacy
      ? m(message('reviewRun.trail.duration', { duration: m(durationMessage(run.startedAt, run.endedAt)) }))
      : null,
  ].filter((part): part is string => part !== null);
  return {
    id: 'result',
    tone: undelivered > 0 ? 'warning' : 'positive',
    event: <span className={LAYER_TITLE}>{m(message('reviewRun.layer.result', {}))}</span>,
    detail: (
      <p data-layer="result" className={FACTS}>
        {facts.join(sep)}
      </p>
    ),
    time: last ? clock(last) : '',
  };
}

function Trail({ detail, m }: { detail: ReviewRunDetail; m: M }) {
  const { run } = detail;
  const layers: TimelineEntry[] = [];
  if (!run.legacy) layers.push(inputLayer(detail, m));
  if (!run.legacy && run.status !== 'prepare_failed') layers.push(readsLayer(detail, m));
  if (run.judgment || run.status === 'incomplete') layers.push(judgmentLayer(detail, m));
  if (detail.items.length > 0 || run.judgment || run.status === 'incomplete') layers.push(resultLayer(detail, m));
  if (layers.length === 0) return null;
  return (
    <PanelSection
      title={m(message('reviewRun.trail.title', {}))}
      className="lg:w-[420px] lg:shrink-0"
      count={
        <span className="flex gap-[8px] font-sans text-row">
          <span>{m(message('reviewRun.trail.layers', { n: layers.length }))}</span>
          {!run.legacy ? (
            <span>
              {m(message('reviewRun.trail.duration', { duration: m(durationMessage(run.startedAt, run.endedAt)) }))}
            </span>
          ) : null}
        </span>
      }
    >
      <Timeline entries={layers} label={m(message('reviewRun.trail.title', {}))} />
    </PanelSection>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-[2px]">
      <span className="text-meta text-text-muted">{label}</span>
      <span className="text-row text-text">{children}</span>
    </div>
  );
}

function RunFacts({ detail, m }: { detail: ReviewRunDetail; m: M }) {
  const narrow = useNarrowScreen();
  const { run } = detail;
  if (narrow) {
    const sep = m(message('reviewRuns.separator', {}));
    const lines = [
      [
        m(message('reviewRun.meta.ranAt', { time: shortDateTime(run.startedAt) })),
        run.input
          ? m(
              message('reviewRun.meta.window', {
                from: monthDay(run.input.windowStart),
                to: monthDay(run.input.windowEnd),
              }),
            )
          : null,
      ],
      [
        run.threadsRead !== null && run.sessionThreads !== null
          ? m(message('reviewRun.meta.threads', { read: run.threadsRead, total: run.sessionThreads }))
          : null,
      ],
      [
        run.candidates !== null ? m(message('reviewRun.meta.candidates', { n: run.candidates })) : null,
        m(message('reviewRun.meta.submitted', { n: run.submitted })),
        m(message('reviewRun.meta.pushed', { n: run.pushed })),
      ],
    ].map((parts) => parts.filter((part): part is string => part !== null).join(sep));
    return (
      <div className="flex flex-col gap-[2px] text-row text-text-secondary">
        {lines.filter(Boolean).map((line) => (
          <span key={line}>{line}</span>
        ))}
        <span className="font-mono text-meta">{m(message('reviewRun.meta.runId', { id: run.runId }))}</span>
      </div>
    );
  }
  return (
    <Panel className="flex flex-wrap gap-x-[32px] gap-y-[8px] px-[16px] py-[10px]" data-run-facts>
      <Field label={m(message('reviewRun.field.ranAt', {}))}>{shortDateTime(run.startedAt)}</Field>
      {run.input ? (
        <Field label={m(message('reviewRun.field.window', {}))}>
          {m(
            message('reviewRun.field.windowValue', {
              from: monthDay(run.input.windowStart),
              to: monthDay(run.input.windowEnd),
            }),
          )}
        </Field>
      ) : null}
      {run.threadsRead !== null && run.sessionThreads !== null ? (
        <Field label={m(message('reviewRun.field.threads', {}))}>
          {m(message('reviewRun.field.threadsValue', { read: run.threadsRead, total: run.sessionThreads }))}
        </Field>
      ) : null}
      {run.candidates !== null ? (
        <Field label={m(message('reviewRun.field.candidates', {}))}>{run.candidates}</Field>
      ) : null}
      <Field label={m(message('reviewRun.field.submitted', {}))}>{run.submitted}</Field>
      <Field label={m(message('reviewRun.field.pushed', {}))}>{run.pushed}</Field>
      {!run.legacy ? (
        <Field label={m(message('reviewRun.field.duration', {}))}>
          {m(durationMessage(run.startedAt, run.endedAt))}
        </Field>
      ) : null}
      <Field label={m(message('reviewRun.field.runId', {}))}>
        <span className="font-mono text-[12px]">{run.runId}</span>
      </Field>
    </Panel>
  );
}

export default function ReviewRunPage() {
  const m = useMessage();
  const { runId = '' } = useParams();
  const result = useFetchJson<ReviewRunDetail>(`${REVIEW_RUNS_API}/${encodeURIComponent(runId)}`);
  const detail = result.data;
  const notFound = result.error?.message.startsWith('HTTP 404') ?? false;
  const rows = detail ? notPushedRows(detail) : [];

  return (
    <PageScaffold className="h-full">
      <div className="px-[16px] pt-[16px] md:px-[32px] md:pt-[20px]">
        <BackLink to={REVIEW_RUNS_ROUTE}>{m(message('reviewRun.back', {}))}</BackLink>
      </div>
      {detail ? (
        <PageHeader
          className="pt-[12px] md:pt-[12px]"
          title={m(message('reviewRun.title', { date: fullDate(detail.run.startedAt) }))}
          titleAside={<RunStatus status={detail.run.status} m={m} />}
        />
      ) : null}
      <PageBody className="flex flex-col gap-[16px]">
        {detail === null ? (
          result.loading ? (
            <p className="text-row text-text-muted">{m(message('reviewRuns.loading', {}))}</p>
          ) : (
            <div className="flex flex-col items-start gap-[8px] text-row">
              <p className="text-text">{m(message(notFound ? 'reviewRun.notFound' : 'reviewRun.loadFailed', {}))}</p>
              {!notFound ? (
                <TextLink intent="action" onClick={() => void result.refresh()}>
                  {m(message('reviewRuns.retry', {}))}
                </TextLink>
              ) : null}
            </div>
          )
        ) : (
          <>
            <RunFacts detail={detail} m={m} />
            <div className="flex min-w-0 flex-col gap-[16px] lg:flex-row lg:items-start lg:gap-[20px]">
              <div className="flex min-w-0 flex-col gap-[16px] lg:flex-1">
                {detail.items
                  .filter((item) => item.status !== 'rejected')
                  .map((item, i) => (
                    <PushedCard key={item.id} item={item} n={i + 1} m={m} />
                  ))}
                {rows.length > 0 ? <NotPushed rows={rows} m={m} /> : null}
              </div>
              <Trail detail={detail} m={m} />
            </div>
          </>
        )}
      </PageBody>
    </PageScaffold>
  );
}
