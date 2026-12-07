import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { Tooltip } from '../../components/ui/Tooltip';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { clockText } from './clock';
import { barBox, traceScale, type AgentTrace, type Span, type TraceRow, type TraceStep } from './agentTrace';
import { CallHead, CallRows, CardRow, rowLabel, traceDuration } from './TraceGantt';

type MessageRenderer = ReturnType<typeof useMessage>;

export interface TurnRetry {
  key: string;
  span: Span;
  text: string;
  recovered: boolean;
}

type Tone = 'think' | 'tool' | 'failed' | 'event';

interface Segment {
  key: string;
  span: Span;
  tone: Tone;
  row: TraceRow | null;
  retry: TurnRetry | null;
  thinking: boolean;
}

const BAR_WIDTH = 420;

function segmentsOf(trace: AgentTrace, retries: TurnRetry[]): Segment[] {
  const segments: Segment[] = [];
  for (const row of trace.rows) {
    if (row.kind === 'step') {
      if (row.think)
        segments.push({ key: `${row.key}:think`, span: row.think, tone: 'think', row, retry: null, thinking: true });
      if (row.tool)
        segments.push({
          key: `${row.key}:tool`,
          span: row.tool,
          tone: row.failed ? 'failed' : 'tool',
          row,
          retry: null,
          thinking: false,
        });
    } else if (row.kind === 'final') {
      segments.push({ key: row.key, span: row.think, tone: 'think', row, retry: null, thinking: true });
    } else if (row.kind === 'event') {
      segments.push({
        key: row.key,
        span: { from: row.at, to: row.at },
        tone: 'event',
        row,
        retry: null,
        thinking: false,
      });
    } else if (row.kind === 'gap' && (row.reason === 'queue' || row.reason === 'container')) {
      segments.push({ key: row.key, span: row.span, tone: 'event', row, retry: null, thinking: false });
    } else if (row.kind === 'phase') {
      segments.push({ key: row.key, span: row.span, tone: 'tool', row, retry: null, thinking: false });
    }
  }
  for (const retry of retries)
    segments.push({ key: retry.key, span: retry.span, tone: 'failed', row: null, retry, thinking: false });
  return segments.sort((a, b) => a.span.from - b.span.from);
}

function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(BAR_WIDTH);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const read = () => {
      const next = node.getBoundingClientRect().width;
      if (next > 0) setWidth(Math.round(next));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

function segmentName(segment: Segment, trace: AgentTrace, m: MessageRenderer): string {
  if (segment.retry) return m({ key: 'sessionTurns.process.retry', params: {} });
  if (segment.thinking && segment.row?.kind === 'step') return m({ key: 'sessionTurns.gantt.thinkOnly', params: {} });
  return segment.row ? rowLabel(segment.row, m, undefined, trace.trigger) : '';
}

function segmentResult(segment: Segment, m: MessageRenderer): string | null {
  if (segment.retry)
    return segment.retry.recovered ? m({ key: 'sessionTurns.process.retryOk', params: {} }) : segment.retry.text;
  if (segment.row?.kind !== 'step' || segment.thinking || segment.row.calls.length === 0) return null;
  const step = segment.row;
  const unknown = step.calls.some((call) => call.status === 'unknown');
  return m({
    key: step.failed
      ? 'sessionTurns.gantt.statusFailure'
      : unknown
        ? 'sessionTurns.gantt.statusUnknown'
        : 'sessionTurns.gantt.statusSuccess',
    params: {},
  });
}

function segmentTip(segment: Segment, trace: AgentTrace, m: MessageRenderer): string {
  const name = segmentName(segment, trace, m);
  const d = traceDuration(segment.span.to - segment.span.from, m);
  const result = segmentResult(segment, m);
  return result
    ? m({ key: 'sessionTurns.gantt.segmentTip', params: { name, result, d } })
    : m({ key: 'sessionTurns.gantt.segmentTipShort', params: { name, d } });
}

export function TurnTimeBar({
  trace,
  retries,
  selected,
  onSelect,
}: {
  trace: AgentTrace;
  retries: TurnRetry[];
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  const m = useMessage();
  const [ref, width] = useWidth();
  const scale = traceScale(trace, width);
  const segments = segmentsOf(trace, retries);
  return (
    <div
      ref={ref}
      role="group"
      aria-label={m({ key: 'sessionTurns.drawer.timebar', params: {} })}
      data-turn-timebar
      className="relative h-[10px] w-[420px] max-w-full shrink-0 rounded-[2px] bg-hover"
    >
      {segments.map((segment) => {
        const box = barBox(scale, segment.span);
        const current = selected === segment.key;
        return (
          <Tooltip key={segment.key} content={segmentTip(segment, trace, m)} delay={150}>
            <button
              type="button"
              aria-label={segmentTip(segment, trace, m)}
              aria-pressed={current}
              data-timebar-segment={segment.tone}
              data-segment-key={segment.key}
              onClick={() => onSelect(current ? null : segment.key)}
              className={cn(
                'focus-ring absolute top-0 h-[10px] rounded-[2px] outline-none',
                segment.tone === 'think' && 'bg-border-strong',
                segment.tone === 'tool' && 'bg-text-secondary',
                segment.tone === 'failed' && 'bg-danger',
                segment.tone === 'event' && 'bg-idle',
              )}
              style={{ left: box.left, width: box.width }}
            >
              {current ? (
                <span
                  aria-hidden
                  className="pointer-events-none absolute -inset-x-[2px] -top-[3px] h-[16px] rounded-[4px] border-[1.5px] border-accent"
                />
              ) : null}
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

function CardFrame({ head, onClose, children }: { head: ReactNode; onClose: () => void; children?: ReactNode }) {
  const m = useMessage();
  return (
    <div
      data-turn-segment-card
      className="flex w-full max-w-[760px] min-w-0 flex-col gap-[8px] rounded-md border border-border bg-surface px-[16px] py-[12px]"
    >
      <div className="flex min-w-0 items-baseline gap-[10px]">
        <div className="min-w-0 flex-1">{head}</div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 text-[12px] leading-[16px] text-text-muted hover:text-text"
          data-segment-card-close
        >
          {m({ key: 'sessionTurns.drawer.close', params: {} })}
        </button>
      </div>
      {children}
    </div>
  );
}

function PlainHead({ name, status, span }: { name: string; status?: ReactNode; span: Span }) {
  const m = useMessage();
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-[10px] gap-y-[2px]">
      <span className="text-[13px] font-semibold leading-[18px] text-text">{name}</span>
      {status}
      <span className="text-[12px] leading-[16px] text-text-muted">
        {m({
          key: 'sessionTurns.gantt.startedFor',
          params: { time: clockText(new Date(span.from), true), d: traceDuration(span.to - span.from, m) },
        })}
      </span>
    </div>
  );
}

export function TurnSegmentCard({
  trace,
  retries,
  segmentKey,
  onClose,
}: {
  trace: AgentTrace;
  retries: TurnRetry[];
  segmentKey: string;
  onClose: () => void;
}) {
  const m = useMessage();
  const segment = segmentsOf(trace, retries).find((candidate) => candidate.key === segmentKey);
  if (!segment) return null;
  if (segment.retry)
    return (
      <CardFrame
        onClose={onClose}
        head={
          <PlainHead
            name={segmentName(segment, trace, m)}
            span={segment.span}
            status={
              segment.retry.recovered ? (
                <span className="text-[12px] leading-[16px] text-warning">
                  {m({ key: 'sessionTurns.process.retryOk', params: {} })}
                </span>
              ) : null
            }
          />
        }
      >
        <CardRow label={m({ key: 'sessionTurns.gantt.error', params: {} })}>
          <p className="whitespace-pre-wrap break-all font-mono text-[12px] leading-[18px] text-danger-text">
            {segment.retry.text}
          </p>
        </CardRow>
      </CardFrame>
    );
  const row = segment.row;
  if (row?.kind === 'step' && !segment.thinking && row.calls.length > 0) {
    const step: TraceStep = row;
    return (
      <CardFrame onClose={onClose} head={<CallHead call={step.calls[0]} step={step} />}>
        <CallRows call={step.calls[0]} step={step} trace={trace} />
        {step.calls.slice(1).map((call) => (
          <div key={call.key} className="flex min-w-0 flex-col gap-[8px] border-t border-border pt-[8px]">
            <CallHead call={call} step={step} />
            <CallRows call={call} step={step} trace={trace} />
          </div>
        ))}
      </CardFrame>
    );
  }
  return <CardFrame onClose={onClose} head={<PlainHead name={segmentName(segment, trace, m)} span={segment.span} />} />;
}
