import { Fragment, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, MoveRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import type {
  IssueInspection,
  IssueInspectionHistoryEntry,
  IssueInspectionView,
  InspectionPathStatus,
  InspectionStepPath,
} from '../../../../src/shared/contracts/issue-inspection';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import { useMessage } from '../../i18n';
import { useFetchJson } from '../../hooks/useFetchJson';
import { usePolling } from '../../hooks/usePolling';
import { useRealtimeSignal } from '../../hooks/useRealtimeSignal';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { apiFetch } from '../../lib/apiFetch';
import { cn } from '../../lib/cn';
import { formatClockTime } from '../../lib/format';
import { ScaledInspectionPath } from './InspectionDiagram';
import { Notice } from '../ui/Notice';
import { Button } from '../ui/Button';
import { useLocale } from '../../i18n';
import { formatShortDateTime } from '../../lib/format';

const tones: Record<InspectionPathStatus, string> = {
  ok: 'border-border-strong bg-surface text-text',
  broken: 'border-danger bg-danger-soft text-text',
  misrecorded: 'border-warning bg-warning-soft text-text',
  unknown: 'border-border-strong border-dashed bg-transparent text-text-muted',
};
const strokes: Record<InspectionPathStatus, string> = {
  ok: 'var(--color-text-muted)',
  broken: 'var(--color-danger)',
  misrecorded: 'var(--color-warning)',
  unknown: 'var(--color-text-muted)',
};

function pathLayout(path: InspectionStepPath) {
  const steps = [...path.steps].sort((a, b) => a.order - b.order);
  const positions = new Map<number, { column: number; row: number }>();
  const occupied = new Set<string>();
  let lastRow = 0;
  function visit(order: number, column: number, row: number) {
    if (positions.has(order)) return;
    while (occupied.has(`${column}:${row}`)) row = ++lastRow;
    lastRow = Math.max(lastRow, row);
    positions.set(order, { column, row });
    occupied.add(`${column}:${row}`);
    const targets = path.edges.filter((edge) => edge.from === order).sort((a, b) => a.to - b.to);
    targets.forEach((edge, index) => visit(edge.to, index === 0 ? column + 1 : column, index === 0 ? row : ++lastRow));
  }
  for (const step of steps) if (!positions.has(step.order)) visit(step.order, 0, positions.size ? ++lastRow : 0);
  return { steps, positions };
}

export function InspectionPath({ path }: { path: InspectionStepPath }) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const steps = [...path.steps].sort((a, b) => a.order - b.order);
  const neighbour = new Set(steps.slice(1).map((step, index) => `${steps[index]!.order}-${step.order}`));
  const edgeBetween = (from: number, to: number) => path.edges.find((edge) => edge.from === from && edge.to === to);
  const extraEdges = path.edges.filter((edge) => !neighbour.has(`${edge.from}-${edge.to}`));
  const stepName = (order: number) => steps.find((step) => step.order === order)?.label ?? String(order);
  return (
    <section className="flex min-w-0 flex-col gap-4 rounded-md border border-border bg-surface p-4 md:px-6 md:py-5">
      <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="flex flex-col gap-[2px]">
          <h2 className="text-[15px] font-semibold leading-5 text-text">{m(message('inspection.path', {}))}</h2>
          <p className="text-meta text-text-muted">{m(message('inspection.pathHint', {}))}</p>
        </div>
        <ul className="hidden flex-wrap gap-x-4 gap-y-1 text-meta text-text-secondary md:flex">
          {(['broken', 'misrecorded', 'ok', 'unknown'] as const).map((status) => (
            <li key={status} className="flex items-center gap-[6px]">
              <span aria-hidden className={cn('size-[10px] rounded-[3px] border', tones[status])} />
              {m(message(`inspection.${status}`, {}))}
            </li>
          ))}
        </ul>
      </header>
      <ol
        className="flex flex-col gap-2 md:flex-row md:items-center md:gap-0"
        aria-label={m(message('inspection.path', {}))}
      >
        {steps.map((step, index) => {
          const last = index === steps.length - 1;
          const edge = last ? undefined : edgeBetween(step.order, steps[index + 1]!.order);
          const status = edge?.status ?? 'unknown';
          return (
            <Fragment key={step.order}>
              <li
                data-path-step={step.order}
                className={cn(
                  'flex min-w-0 flex-col gap-1 rounded-md border px-[14px] py-3 [overflow-wrap:anywhere] md:w-[240px] md:shrink-0',
                  tones[step.status],
                )}
              >
                <div className="flex items-baseline justify-between gap-2 text-meta text-text-muted">
                  <p>
                    {step.module}
                    <span className={step.status === 'ok' ? 'sr-only' : 'md:sr-only'}>
                      {m(message('usage.listJoin', {}))}
                      {m(message(`inspection.${step.status}`, {}))}
                    </span>
                  </p>
                  {step.at ? (
                    <time
                      className="shrink-0 tabular-nums md:hidden"
                      dateTime={step.at}
                      title={format.absolute(step.at)}
                    >
                      {formatClockTime(step.at)}
                    </time>
                  ) : null}
                </div>
                <h3 className="text-row font-medium text-text">{step.label}</h3>
                <p className="text-meta text-text-secondary">{step.action}</p>
              </li>
              {last ? null : (
                <li
                  aria-hidden={edge ? undefined : true}
                  data-path-edge={edge ? `${edge.from}-${edge.to}` : undefined}
                  title={edge?.label}
                  className="hidden min-w-[72px] flex-1 flex-col items-center gap-[2px] px-1 md:flex"
                  style={{ color: strokes[status] }}
                >
                  <span className="h-[14px] text-[11px] leading-[14px] tabular-nums">
                    {step.at ? (
                      <time dateTime={step.at} title={format.absolute(step.at)}>
                        {formatClockTime(step.at)}
                      </time>
                    ) : null}
                  </span>
                  <span className="flex w-full items-center">
                    <span
                      className={cn(
                        'h-0 flex-1 border-t-2',
                        status === 'broken' || status === 'unknown' ? 'border-dashed' : 'border-solid',
                      )}
                      style={{ borderColor: 'currentColor' }}
                    />
                    <ChevronRight size={14} aria-hidden className="-ml-[6px] shrink-0" />
                  </span>
                  {edge ? <span className="sr-only">{edge.label}</span> : null}
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
      {extraEdges.length > 0 ? (
        <ul className="flex flex-col gap-1 text-meta text-text-secondary">
          {extraEdges.map((edge, index) => (
            <li key={index} data-path-edge={`${edge.from}-${edge.to}`} style={{ color: strokes[edge.status] }}>
              {stepName(edge.from)}
              <MoveRight size={12} aria-hidden className="mx-[6px] inline shrink-0" />
              {stepName(edge.to)}
              <span className="ml-3">{edge.label}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {path.after && (
        <div className="border-t border-border pt-3 text-row text-text-secondary">
          <h3 className="text-meta text-text-muted">{m(message('inspection.after', {}))}</h3>
          <p className="whitespace-pre-wrap">{path.after}</p>
        </div>
      )}
    </section>
  );
}

function InspectionHistory({ entries }: { entries: IssueInspectionHistoryEntry[] }) {
  const m = useMessage();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  if (!entries.length) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="flex flex-col gap-[6px] border-t border-border pt-3 text-meta" data-inspection-history>
      <button
        type="button"
        className="flex items-center gap-[6px] self-start text-accent-text"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Chevron size={14} aria-hidden className="shrink-0" />
        {m(message('inspection.history', { count: String(entries.length) }))}
      </button>
      {open && (
        <ul className="flex flex-col gap-[6px]">
          {entries.map((entry) => (
            <li
              key={entry.inspectedAt}
              className="flex flex-col gap-[2px] md:flex-row md:items-center md:gap-4 md:pl-5"
            >
              <time className="shrink-0 tabular-nums text-text-muted md:w-[84px]" dateTime={entry.inspectedAt}>
                {formatShortDateTime(entry.inspectedAt, locale)}
              </time>
              <span className="min-w-0 text-row text-text md:flex-1 [overflow-wrap:anywhere]">{entry.summary}</span>
              <span className="text-text-muted">{entry.model ?? m(message('inspection.modelUnrecorded', {}))}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const BOARD_STREAM = '/api/runtime-board/stream';
const ISSUES_DIRTY = ['issues-dirty'] as const;

export function ProblemInspection({
  issueKey,
  automatic,
  technical,
}: {
  issueKey: string;
  automatic: boolean;
  technical?: (latest: IssueInspection | null) => ReactNode;
}) {
  const m = useMessage(),
    format = useRuntimeFormat();
  const locale = useLocale();
  const url = `/api/runtime-board/issues/${encodeURIComponent(issueKey)}/inspection`;
  const result = useFetchJson<IssueInspectionView>(url);
  const current = result.dataUrl === url ? result.data : null;
  const latest = current?.latest;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MessageRef | null>(null);
  const inFlight = useRef(false);
  const running = current?.run?.status === 'running';
  useRealtimeSignal(BOARD_STREAM, ISSUES_DIRTY, () => void result.refresh());
  usePolling(() => void result.refresh(), running ? 5000 : 30_000);
  async function rerun() {
    if (inFlight.current || running) return;
    inFlight.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const response = await apiFetch(url, { method: 'POST' });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { status?: string } | null;
        const key =
          response.status === 401 || response.status === 403
            ? 'login'
            : body?.status === 'paused'
              ? 'paused'
              : body?.status === 'daily_limit'
                ? 'dailyLimit'
                : 'unavailable';
        setFailure(message(`inspection.${key}`, {}));
      } else await result.refresh();
    } catch {
      setFailure(message('inspection.unavailable', {}));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const path = latest?.path;
  const scaled = path && 'scale' in path ? path : null;
  const merged = latest?.mergedIssues ?? [];
  const status = (
    <>
      {result.error && (
        <p role="alert" className="text-[13px] text-danger-text">
          {m(message('inspection.loadFailed', {}))}{' '}
          <button type="button" className="text-accent-text" onClick={() => void result.refresh()}>
            {m(message('inspection.refresh', {}))}
          </button>
        </p>
      )}
      {failure && (
        <p role="alert" className="text-[13px] text-danger-text">
          {m(failure)}
        </p>
      )}
      {running || busy ? (
        <p role="status" className="text-[13px] text-text-secondary">
          {m(message('inspection.running', {}))}
          {running && current?.run && (
            <time className="ml-2" dateTime={current.run.startedAt}>
              {m(message('inspection.startedAt', { time: format.absolute(current.run.startedAt) }))}
            </time>
          )}
        </p>
      ) : current?.run?.status === 'failed' ? (
        <Notice tone="error">{m(message('inspection.failed', {}))}</Notice>
      ) : null}
      {!current && result.loading && (
        <p role="status" className="text-[13px] text-text-muted">
          {m(message('inspection.loading', {}))}
        </p>
      )}
      {current && !latest && !running && !busy && !result.error && (
        <p className="text-[13px] text-text-muted">
          {m(message(automatic ? 'inspection.empty' : 'inspection.manualOnly', {}))}
        </p>
      )}
      {(current?.newOccurrences ?? 0) > 0 && (
        <p role="status" className="rounded-sm bg-warning-soft px-3 py-2 text-[13px] text-text">
          {m(message('inspection.newOccurrences', { count: format.number(current!.newOccurrences) }))}
        </p>
      )}
    </>
  );
  return (
    <div className="flex min-w-0 flex-col gap-[24px]" data-inspection>
      {merged.length > 1 && (
        <p className="text-row text-text-muted [overflow-wrap:anywhere]">
          {m(
            message('inspection.merged', {
              count: format.number(merged.length),
              titles: merged.map((issue) => issue.title).join(m(message('inspection.listSeparator', {}))),
            }),
          )}
        </p>
      )}
      <section
        className="flex flex-col gap-3 rounded-md border border-border bg-surface p-4 md:gap-[14px] md:px-6 md:py-5"
        aria-label={m(message('inspection.title', {}))}
      >
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 max-md:contents">
          <h2 className="text-[15px] font-semibold leading-5 text-text">{m(message('inspection.title', {}))}</h2>
          <Button
            size="sm"
            className="max-md:order-last max-md:w-full"
            disabled={busy || running || (result.loading && !current)}
            onClick={() => void rerun()}
          >
            {m(message(latest ? 'inspection.rerun' : 'inspection.start', {}))}
          </Button>
        </header>
        {status}
        {latest && (
          <>
            <dl className="flex flex-wrap gap-x-7 gap-y-[10px] md:gap-x-10 md:gap-y-3">
              <div className="flex flex-col gap-[2px]">
                <dt className="text-meta text-text-muted">{m(message('detail.checkTime', {}))}</dt>
                <dd className="text-row text-text">{formatShortDateTime(latest.inspectedAt, locale)}</dd>
              </div>
              {current?.latestBy && (
                <>
                  <div className="flex flex-col gap-[2px]">
                    <dt className="text-meta text-text-muted">{m(message('inspection.inspector', {}))}</dt>
                    <dd className="text-row text-text">{m(message('inspection.inspectorName', {}))}</dd>
                  </div>
                  <div className="flex flex-col gap-[2px]">
                    <dt className="text-meta text-text-muted">{m(message('inspection.model', {}))}</dt>
                    <dd className="text-row text-text">
                      {current.latestBy.model ?? m(message('inspection.modelUnrecorded', {}))}
                    </dd>
                  </div>
                </>
              )}
              <div className="flex flex-col gap-[2px]">
                <dt className="text-meta text-text-muted">{m(message('detail.checkVersion', {}))}</dt>
                <dd className="flex items-center gap-[6px] text-row text-text">
                  <span className="font-mono text-[12px] leading-4" title={latest.basis.revision}>
                    {latest.basis.revision.slice(0, 7)}
                  </span>
                  <span className="text-meta text-text-muted">{m(message('detail.checkCommit', {}))}</span>
                </dd>
              </div>
            </dl>
            <p className="text-[15px] font-semibold leading-[22px] text-text md:text-h2 [overflow-wrap:anywhere]">
              {latest.cause.text}
            </p>
            <div className="grid gap-x-10 gap-y-3 md:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1">
                <h3 className="text-meta text-text-muted">
                  {m(message(latest.action.needed ? 'inspection.action' : 'inspection.notNeeded', {}))}
                </h3>
                <p className="text-[14px] leading-5 text-text [overflow-wrap:anywhere]">{latest.action.text}</p>
              </div>
              {latest.cause.missing && (
                <div className="flex min-w-0 flex-col gap-1">
                  <h3 className="text-meta text-text-muted">{m(message('inspection.notKnown', {}))}</h3>
                  <p className="text-[14px] leading-5 text-text [overflow-wrap:anywhere]">{latest.cause.missing}</p>
                </div>
              )}
            </div>
            <InspectionHistory entries={current?.history ?? []} />
          </>
        )}
      </section>
      {scaled ? (
        <ScaledInspectionPath path={scaled} />
      ) : path && 'steps' in path && path.steps.length ? (
        <InspectionPath path={path} />
      ) : null}
      {technical ? technical(latest ?? null) : null}
    </div>
  );
}
