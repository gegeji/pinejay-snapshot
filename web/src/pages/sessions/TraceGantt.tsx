import { ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { useMessage } from '../../i18n';
import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { cn } from '../../lib/cn';
import { readableKind } from '../../lib/format';
import { clockText } from './clock';
import {
  afterFailure,
  barBox,
  traceScale,
  traceTicks,
  type AgentTrace,
  type Span,
  type TraceCall,
  type TraceEvent,
  type TraceRow,
  type TraceScale,
  type TraceStep,
} from './agentTrace';

type MessageRenderer = ReturnType<typeof useMessage>;

export function traceDuration(ms: number | null, m: MessageRenderer, precise = false): string {
  if (ms === null || !Number.isFinite(ms)) return '';
  if (precise && ms >= 100 && ms < 1000)
    return m({ key: 'sessionTurns.gantt.seconds', params: { n: (ms / 1000).toFixed(1) } });
  if (ms < 1000) return m({ key: 'sessionTurns.gantt.underSecond', params: {} });
  const seconds = ms / 1000;
  if (seconds < 10) return m({ key: 'sessionTurns.gantt.seconds', params: { n: seconds.toFixed(1) } });
  if (seconds < 60) return m({ key: 'sessionTurns.gantt.seconds', params: { n: String(Math.round(seconds)) } });
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return m({ key: 'sessionTurns.gantt.hours', params: { h: String(hours), min: String(minutes) } });
  return m({ key: 'sessionTurns.gantt.minutes', params: { min: String(minutes), s: String(total % 60) } });
}

export interface TraceUsage {
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  costEstimated?: boolean;
}

export function TraceSummaryText({
  trace,
  usage = null,
  withTotal = true,
}: {
  trace: AgentTrace;
  usage?: TraceUsage | null;
  withTotal?: boolean;
}) {
  const m = useMessage();
  const format = useRuntimeFormat();
  const s = trace.summary;
  const model = usage?.model ?? s.model;
  const tokensIn = usage?.tokensIn ?? s.tokensIn;
  const tokensOut = usage?.tokensOut ?? s.tokensOut;
  const cost = usage?.costUsd ?? null;
  const parts: Array<{ text: string; danger?: boolean }> = withTotal
    ? [{ text: m({ key: 'sessionTurns.gantt.summaryTotal', params: { d: traceDuration(s.totalMs, m) } }) }]
    : [];
  if (s.queueMs !== null && s.queueMs >= 1000)
    parts.push({ text: m({ key: 'sessionTurns.gantt.summaryQueue', params: { d: traceDuration(s.queueMs, m) } }) });
  if (s.containerMs !== null)
    parts.push({
      text: m({ key: 'sessionTurns.gantt.summaryContainer', params: { d: traceDuration(s.containerMs, m) } }),
    });
  else if (s.unrecordedStartMs !== null)
    parts.push({
      text: m({
        key: 'sessionTurns.gantt.summaryUnrecordedStart',
        params: { d: traceDuration(s.unrecordedStartMs, m) },
      }),
    });
  if (s.steps > 0) parts.push({ text: m({ key: 'sessionTurns.gantt.summarySteps', params: { n: s.steps } }) });
  if (s.calls > 0)
    parts.push({
      text:
        s.unknown > 0
          ? m({ key: 'sessionTurns.process.toolsUnknown', params: { total: s.calls, unknown: s.unknown } })
          : m({ key: 'sessionTurns.gantt.summaryCalls', params: { n: s.calls } }),
    });
  if (s.failures > 0)
    parts.push({ text: m({ key: 'sessionTurns.gantt.summaryFailures', params: { n: s.failures } }), danger: true });
  if (s.retries > 0) parts.push({ text: m({ key: 'sessionTurns.process.retries', params: { n: s.retries } }) });
  if (model) parts.push({ text: model });
  if (tokensIn !== null)
    parts.push({ text: m({ key: 'sessionTurns.gantt.summaryTokensIn', params: { v: format.compact(tokensIn) } }) });
  if (tokensOut !== null)
    parts.push({ text: m({ key: 'sessionTurns.gantt.summaryTokensOut', params: { v: format.compact(tokensOut) } }) });
  if (cost !== null)
    parts.push({
      text: m({
        key: usage?.costEstimated ? 'sessionTurns.gantt.summaryCostAbout' : 'sessionTurns.gantt.summaryCost',
        params: { v: cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2) },
      }),
    });
  const separator = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
  return (
    <span data-trace-summary>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? separator : null}
          <span className={part.danger ? 'text-danger-text' : undefined}>{part.text}</span>
        </Fragment>
      ))}
    </span>
  );
}

const GRID = 'grid grid-cols-[minmax(0,200px)_minmax(0,1fr)_56px_56px]';
const NUMBER = 'text-right text-[12px] leading-[16px] tabular-nums text-text-muted';
const MONO = 'font-mono text-[12px] leading-[18px]';
const SUFFIX = 'ml-[6px] shrink-0 whitespace-nowrap text-[12px] leading-[18px] text-text-muted';
const ACTION = 'w-fit text-[12px] leading-[18px] text-accent-text hover:underline';

function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(272);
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

type BarTone = 'think' | 'tool' | 'failed' | 'event';

function Bar({ scale, span, tone }: { scale: TraceScale; span: Span; tone: BarTone }) {
  const box = barBox(scale, span);
  return (
    <span
      aria-hidden
      data-bar={tone}
      className={cn(
        'absolute rounded-[2px]',
        tone === 'think' ? 'top-[calc(50%-4px)] h-[8px] bg-border-strong' : 'top-[calc(50%-6px)] h-[12px]',
        tone === 'tool' && 'bg-text-secondary',
        tone === 'failed' && 'bg-danger',
        tone === 'event' && 'bg-idle',
      )}
      style={{ left: box.left, width: box.width }}
    />
  );
}

function CallMarks({ scale, calls }: { scale: TraceScale; calls: TraceCall[] }) {
  return (
    <>
      {calls.map((call) => (
        <span
          key={call.key}
          aria-hidden
          data-call-mark={call.failed ? 'failed' : 'ok'}
          className={cn('absolute top-[calc(50%+8px)] h-[3px] w-[2px]', call.failed ? 'bg-danger' : 'bg-text-muted')}
          style={{ left: Math.min(scale.x(call.at), scale.width - 2) }}
        />
      ))}
    </>
  );
}

export function CardShell({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      data-trace-detail
      className={cn(
        'my-[4px] ml-[20px] flex min-w-0 flex-col gap-[8px] rounded-md bg-hover px-[14px] py-[12px]',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function CardRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-[12px]" data-card-row={label}>
      <span className="min-w-[32px] shrink-0 whitespace-nowrap text-[12px] leading-[18px] text-text-muted">
        {label}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">{children}</div>
    </div>
  );
}

const ARGS_PREVIEW = 160;
const SCRIPT_PREVIEW_LINES = 3;
const RESULT_PREVIEW_LINES = 3;

function Expandable({ text, preview, more }: { text: string; preview: string | null; more: string }) {
  const [whole, setWhole] = useState(false);
  return (
    <>
      <pre className={cn(MONO, 'min-w-0 whitespace-pre-wrap break-all text-text-secondary')}>
        {whole || preview === null ? text : preview}
      </pre>
      {preview !== null && !whole ? (
        <button type="button" className={ACTION} onClick={() => setWhole(true)}>
          {more}
        </button>
      ) : null}
    </>
  );
}

function resultLines(text: string): string {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return text;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (Array.isArray(value)) return `[${value.map((entry) => JSON.stringify(entry)).join(',\n ')}]`;
    if (value && typeof value === 'object')
      return `{${Object.entries(value)
        .map(([key, entry]) => `${JSON.stringify(key)}: ${JSON.stringify(entry)}`)
        .join(',\n ')}}`;
    return text;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return text;
  }
}

function ResultRow({ text }: { text: string }) {
  const m = useMessage();
  const shown = resultLines(text);
  const lines = shown.split('\n');
  return (
    <CardRow label={m({ key: 'sessionTurns.gantt.result', params: {} })}>
      <Expandable
        text={shown}
        preview={lines.length > RESULT_PREVIEW_LINES ? lines.slice(0, RESULT_PREVIEW_LINES).join('\n') : null}
        more={m({ key: 'sessionTurns.gantt.showResult', params: { n: lines.length } })}
      />
    </CardRow>
  );
}

function statusWord(call: Pick<TraceCall, 'status'>, m: MessageRenderer): ReactNode {
  if (call.status === 'failure')
    return (
      <span className="text-[12px] leading-[16px] text-danger-text">
        {m({ key: 'sessionTurns.gantt.statusFailure', params: {} })}
      </span>
    );
  return (
    <span className={cn('text-[12px] leading-[16px]', call.status === 'success' ? 'text-positive' : 'text-text-muted')}>
      {m({
        key: call.status === 'success' ? 'sessionTurns.gantt.statusSuccess' : 'sessionTurns.gantt.statusUnknown',
        params: {},
      })}
    </span>
  );
}

export function afterText(trace: AgentTrace, call: TraceCall, m: MessageRenderer): string {
  const after = afterFailure(trace, call.key);
  if (after.kind === 'retry')
    return m({ key: 'sessionTurns.gantt.afterRetry', params: { step: after.step, label: after.label } });
  if (after.kind === 'next')
    return m({ key: 'sessionTurns.gantt.afterNext', params: { step: after.step, label: after.label } });
  return m({
    key: after.kind === 'final' ? 'sessionTurns.gantt.afterFinal' : 'sessionTurns.gantt.afterNone',
    params: {},
  });
}

function callTiming(call: TraceCall, step: TraceStep | null, m: MessageRenderer): string {
  const separator = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
  const time = clockText(new Date(call.at), true);
  if (step?.script !== null && step?.script !== undefined) {
    const ran = call.durationMs ?? (step.calls.length === 1 ? step.toolMs : null);
    return [
      m({ key: 'sessionTurns.gantt.returnedAt', params: { time } }),
      ran !== null ? m({ key: 'sessionTurns.gantt.scriptCallRan', params: { d: traceDuration(ran, m, true) } }) : null,
    ]
      .filter(Boolean)
      .join(separator);
  }
  return [
    m({ key: 'sessionTurns.gantt.calledAt', params: { time } }),
    call.durationMs !== null
      ? m({ key: 'sessionTurns.gantt.callTook', params: { d: traceDuration(call.durationMs, m, true) } })
      : null,
  ]
    .filter(Boolean)
    .join(separator);
}

export function CallRows({ call, trace, step }: { call: TraceCall; trace: AgentTrace; step: TraceStep | null }) {
  const m = useMessage();
  const args = call.argsText;
  return (
    <>
      {call.error ? (
        <CardRow label={m({ key: 'sessionTurns.gantt.error', params: {} })}>
          <p className={cn(MONO, 'whitespace-pre-wrap break-all text-danger-text')}>{call.error}</p>
        </CardRow>
      ) : null}
      {call.command ? (
        <CardRow label={m({ key: 'sessionTurns.gantt.command', params: {} })}>
          <Expandable
            text={call.command}
            preview={call.command.length > ARGS_PREVIEW ? `${call.command.slice(0, ARGS_PREVIEW)}…` : null}
            more={m({ key: 'sessionTurns.gantt.showArgs', params: {} })}
          />
        </CardRow>
      ) : args && args !== '{}' && args !== '""' ? (
        <CardRow label={m({ key: 'sessionTurns.gantt.args', params: {} })}>
          <Expandable
            text={args}
            preview={args.length > ARGS_PREVIEW ? `${args.slice(0, ARGS_PREVIEW)}…` : null}
            more={m({ key: 'sessionTurns.gantt.showArgs', params: {} })}
          />
        </CardRow>
      ) : null}
      {!call.failed && call.resultText ? <ResultRow text={call.resultText} /> : null}
      {step?.script && step.calls.length === 1 ? <ScriptRow script={step.script} /> : null}
      {call.failed ? (
        <CardRow label={m({ key: 'sessionTurns.gantt.after', params: {} })}>
          <p className="text-[12px] leading-[18px] text-text-secondary" data-after-failure>
            {afterText(trace, call, m)}
          </p>
        </CardRow>
      ) : null}
    </>
  );
}

export function CallHead({ call, step, trailing }: { call: TraceCall; step: TraceStep | null; trailing?: ReactNode }) {
  const m = useMessage();
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-[8px] gap-y-[2px]">
      <span className={cn(MONO, 'font-semibold text-text')}>{call.op ? `${call.tool} ${call.op}` : call.tool}</span>
      {statusWord(call, m)}
      <span className="text-[12px] leading-[16px] text-text-muted">{callTiming(call, step, m)}</span>
      {trailing}
    </div>
  );
}

function CallDetail({ call, step, trace }: { call: TraceCall; step: TraceStep | null; trace: AgentTrace }) {
  return (
    <CardShell>
      <CallHead call={call} step={step} />
      <CallRows call={call} step={step} trace={trace} />
    </CardShell>
  );
}

function ScriptRow({ script }: { script: string }) {
  const m = useMessage();
  const lines = script.split('\n');
  return (
    <CardRow label={m({ key: 'sessionTurns.gantt.script', params: {} })}>
      <Expandable
        text={script}
        preview={lines.length > SCRIPT_PREVIEW_LINES ? lines.slice(0, SCRIPT_PREVIEW_LINES).join('\n') : null}
        more={m({ key: 'sessionTurns.gantt.showScript', params: {} })}
      />
    </CardRow>
  );
}

function StepDetail({ step, trace }: { step: TraceStep; trace: AgentTrace }) {
  const m = useMessage();
  if (step.calls.length === 1 && !step.nested) return <CallDetail call={step.calls[0]} step={step} trace={trace} />;
  const failed = step.calls.filter((call) => call.failed);
  return (
    <CardShell>
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-[8px] gap-y-[2px]">
        <span className={cn(MONO, 'font-semibold text-text')}>
          {step.label || m({ key: 'sessionTurns.gantt.thinkOnly', params: {} })}
        </span>
        {step.calls.length > 0 ? statusWord({ status: step.failed ? 'failure' : 'success' }, m) : null}
        <span className="text-[12px] leading-[16px] text-text-muted">
          {m({ key: 'sessionTurns.gantt.startedAt', params: { time: clockText(new Date(step.at), true) } })}
        </span>
      </div>
      {failed.map((call) => (
        <Fragment key={call.key}>
          {call.error ? (
            <CardRow label={m({ key: 'sessionTurns.gantt.error', params: {} })}>
              <p className={cn(MONO, 'whitespace-pre-wrap break-all text-danger-text')}>
                {call.op ?? call.tool}
                {m({ key: 'sessionTurns.usage.clauseSeparator', params: {} })}
                {call.error}
              </p>
            </CardRow>
          ) : null}
          <CardRow label={m({ key: 'sessionTurns.gantt.after', params: {} })}>
            <p className="text-[12px] leading-[18px] text-text-secondary" data-after-failure>
              {afterText(trace, call, m)}
            </p>
          </CardRow>
        </Fragment>
      ))}
      {step.script ? <ScriptRow script={step.script} /> : null}
    </CardShell>
  );
}

export function rowLabel(
  row: TraceRow,
  m: MessageRenderer,
  phaseLabel: (name: string) => string = (name) => name,
  trigger?: AgentTrace['trigger'],
): string {
  if (row.kind === 'final') return m({ key: 'sessionTurns.gantt.final', params: {} });
  if (row.kind === 'phase') return phaseLabel(row.name);
  if (row.kind === 'event') return eventText(row, m);
  if (row.kind === 'gap') {
    const d = traceDuration(row.span.to - row.span.from, m);
    if (row.reason === 'container')
      return m({
        key: trigger === 'schedule' ? 'sessionTurns.gantt.containerSchedule' : 'sessionTurns.gantt.container',
        params: { d },
      });
    if (row.withEvents && (row.reason === 'beforeMessage' || row.reason === 'beforeSchedule'))
      return m({
        key:
          row.reason === 'beforeSchedule'
            ? 'sessionTurns.gantt.beforeScheduleEvents'
            : 'sessionTurns.gantt.beforeMessageEvents',
        params: { d },
      });
    const keys = {
      queue: 'sessionTurns.gantt.queue',
      beforeSchedule: 'sessionTurns.gantt.beforeSchedule',
      beforeMessage: 'sessionTurns.gantt.beforeMessage',
      unrecorded: 'sessionTurns.gantt.unrecorded',
    } as const;
    return m({ key: keys[row.reason], params: { d } });
  }
  return row.label || m({ key: 'sessionTurns.gantt.thinkOnly', params: {} });
}

function eventText(row: TraceEvent, m: MessageRenderer): string {
  return row.summary?.trim() || readableKind(row.eventKind, m);
}

function Row({
  rowKey,
  callId,
  kind,
  depth = 0,
  selected,
  open,
  faded,
  onSelect,
  toggle,
  label,
  bars,
  think,
  tool,
}: {
  rowKey: string;
  callId?: string;
  kind: string;
  depth?: number;
  selected: boolean;
  open?: boolean;
  faded?: boolean;
  onSelect?: () => void;
  toggle?: ReactNode;
  label: ReactNode;
  bars: ReactNode;
  think?: ReactNode;
  tool?: ReactNode;
}) {
  return (
    <div
      role="row"
      data-trace-row={kind}
      data-trace-key={rowKey}
      data-trace-call-id={callId}
      aria-selected={onSelect ? selected : undefined}
      aria-expanded={toggle && onSelect ? Boolean(open) : undefined}
      tabIndex={onSelect ? 0 : undefined}
      onClick={onSelect}
      onKeyDown={
        onSelect
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect();
              }
            }
          : undefined
      }
      className={cn(
        GRID,
        'relative items-center rounded-xs',
        depth > 0 ? 'h-[28px]' : 'h-[32px]',
        onSelect && 'focus-ring cursor-pointer outline-none hover:bg-hover',
        selected && 'bg-nav-current hover:bg-nav-current',
        faded && 'opacity-50',
      )}
    >
      <div role="cell" className="flex min-w-0 items-center gap-[6px]" style={{ paddingLeft: depth > 0 ? 20 : 0 }}>
        <span className="flex w-[10px] shrink-0 items-center justify-center text-text-muted" aria-hidden>
          {toggle}
        </span>
        <span className="min-w-0 truncate">{label}</span>
      </div>
      <div role="cell" className="relative h-full min-w-0">
        {bars}
      </div>
      <div role="cell" className={NUMBER} data-trace-think>
        {think}
      </div>
      <div role="cell" className={NUMBER} data-trace-tool>
        {tool}
      </div>
    </div>
  );
}

function stepText(step: TraceStep, m: MessageRenderer): ReactNode {
  const more = step.calls.length > 1 ? step.calls.length : 0;
  return (
    <span className="flex min-w-0 items-baseline">
      <span className={cn(MONO, 'min-w-0 truncate text-text')}>
        {step.label || m({ key: 'sessionTurns.gantt.thinkOnly', params: {} })}
      </span>
      {more > 0 ? (
        <span className={SUFFIX}>{m({ key: 'sessionTurns.gantt.moreCalls', params: { n: more } })}</span>
      ) : null}
      {step.otherRun !== null ? (
        <span className={SUFFIX}>
          {m({ key: 'sessionTurns.gantt.otherRun', params: { id: String(step.otherRun) } })}
        </span>
      ) : null}
    </span>
  );
}

function failedWord(m: MessageRenderer) {
  return <span className="text-danger-text">{m({ key: 'sessionTurns.gantt.failed', params: {} })}</span>;
}

const TEXT_LABEL = 'text-[13px] leading-[18px] text-text';

export function TraceGantt({
  trace,
  phaseLabel = (name) => name,
  inset = true,
}: {
  trace: AgentTrace;
  phaseLabel?: (name: string) => string;
  inset?: boolean;
}) {
  const m = useMessage();
  const [axisRef, width] = useWidth();
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const scale = traceScale(trace, width);
  const ticks = traceTicks(trace, scale);
  const select = (key: string) => setSelected((current) => (current === key ? null : key));
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const rows: ReactNode[] = [];
  for (const row of trace.rows) {
    if (row.kind !== 'step') {
      const label = <span className={TEXT_LABEL}>{rowLabel(row, m, phaseLabel, trace.trigger)}</span>;
      if (row.kind === 'event') {
        rows.push(
          <Row
            key={row.key}
            rowKey={row.key}
            kind="event"
            selected={false}
            label={label}
            bars={<Bar scale={scale} span={{ from: row.at, to: row.at }} tone="event" />}
          />,
        );
        continue;
      }
      const span = row.kind === 'final' ? row.think : row.span;
      const compressed = trace.compressed.some((band) => band.from <= span.from && band.to >= span.to);
      const runtime = row.kind === 'gap' && (row.reason === 'queue' || row.reason === 'container');
      rows.push(
        <Row
          key={row.key}
          rowKey={row.key}
          kind={row.kind === 'gap' ? `gap-${row.reason}` : row.kind}
          selected={false}
          label={label}
          bars={
            row.kind === 'gap' && !runtime ? (
              compressed ? null : (
                <span
                  aria-hidden
                  className="absolute top-1/2 h-0 border-t border-dashed border-border-strong"
                  style={{ left: scale.x(span.from), width: Math.max(0, scale.x(span.to) - scale.x(span.from)) }}
                />
              )
            ) : (
              <Bar scale={scale} span={span} tone={runtime ? 'event' : row.kind === 'final' ? 'think' : 'tool'} />
            )
          }
          think={row.kind === 'final' ? traceDuration(span.to - span.from, m) : null}
          tool={row.kind === 'phase' ? traceDuration(span.to - span.from, m) : null}
        />,
      );
      continue;
    }
    const step = row;
    const expanded = step.nested && open.has(step.key);
    rows.push(
      <Row
        key={step.key}
        rowKey={step.key}
        callId={step.calls.length === 1 ? step.calls[0].key : undefined}
        kind="step"
        selected={selected === step.key}
        open={expanded}
        faded={step.otherRun !== null}
        onSelect={() => {
          if (step.nested) toggle(step.key);
          select(step.key);
        }}
        toggle={
          step.calls.length === 0 ? null : expanded || selected === step.key ? (
            <ChevronDown size={10} strokeWidth={2.6} />
          ) : (
            <ChevronRight size={10} strokeWidth={2.6} />
          )
        }
        label={stepText(step, m)}
        bars={
          <>
            {step.think ? <Bar scale={scale} span={step.think} tone="think" /> : null}
            {step.tool && step.toolMs !== null ? (
              <Bar scale={scale} span={step.tool} tone={step.failed ? 'failed' : 'tool'} />
            ) : null}
            {step.nested && !expanded ? <CallMarks scale={scale} calls={step.calls} /> : null}
          </>
        }
        think={step.thinkMs !== null ? traceDuration(step.thinkMs, m) : null}
        tool={step.failed ? failedWord(m) : step.tool ? traceDuration(step.toolMs, m) : null}
      />,
    );
    if (selected === step.key) rows.push(<StepDetail key={`${step.key}:detail`} step={step} trace={trace} />);
    if (!expanded) continue;
    for (const call of step.calls) {
      const key = `${step.key}:${call.key}`;
      rows.push(
        <Row
          key={key}
          rowKey={key}
          callId={call.key}
          kind="call"
          depth={1}
          selected={selected === key}
          faded={call.otherRun !== null && step.otherRun === null}
          onSelect={() => select(key)}
          label={
            <span className="flex min-w-0 items-baseline">
              <span className={cn(MONO, 'min-w-0 truncate text-text-secondary')}>{call.label}</span>
              {call.otherRun !== null && step.otherRun === null ? (
                <span className={SUFFIX}>
                  {m({ key: 'sessionTurns.gantt.otherRun', params: { id: String(call.otherRun) } })}
                </span>
              ) : null}
            </span>
          }
          bars={
            call.durationMs !== null ? (
              <Bar
                scale={scale}
                span={{ from: call.at, to: call.at + call.durationMs }}
                tone={call.failed ? 'failed' : 'tool'}
              />
            ) : null
          }
          tool={call.failed ? failedWord(m) : traceDuration(call.durationMs, m)}
        />,
      );
      if (selected === key) rows.push(<CallDetail key={`${key}:detail`} call={call} step={step} trace={trace} />);
    }
  }

  return (
    <div className={cn('min-w-0 overflow-x-auto', inset && 'px-[12px]')} data-agent-trace>
      <div
        className="relative min-w-[520px]"
        role="table"
        aria-label={m({ key: 'sessionTurns.gantt.aria', params: {} })}
      >
        <div aria-hidden className={cn(GRID, 'pointer-events-none absolute inset-0')}>
          <div />
          <div className="relative">
            {trace.compressed.map((band) => {
              const left = scale.x(band.from);
              return (
                <span
                  key={band.from}
                  data-compressed-band
                  className="absolute inset-y-0 bg-tag"
                  style={{ left, width: Math.max(2, scale.x(band.to) - left) }}
                />
              );
            })}
          </div>
        </div>
        <div role="row" className={cn(GRID, 'relative h-[24px] items-center')}>
          <span role="columnheader" className="text-[12px] leading-[16px] text-text-muted">
            {m({ key: 'sessionTurns.gantt.step', params: {} })}
          </span>
          <div
            role="columnheader"
            ref={axisRef}
            className="relative h-[14px] min-w-0 text-[11px] leading-[14px] text-text-muted"
          >
            <span className="absolute left-0 whitespace-nowrap">{clockText(new Date(trace.start))}</span>
            {ticks.map((tick) => (
              <span
                key={tick.offsetMs}
                data-tick={tick.offsetMs}
                className="absolute whitespace-nowrap"
                style={{ left: tick.x }}
              >
                {tick.offsetMs % 60000 === 0 && tick.offsetMs >= 600000
                  ? m({ key: 'sessionTurns.gantt.tickMinutes', params: { n: String(tick.offsetMs / 60000) } })
                  : m({ key: 'sessionTurns.gantt.tickSeconds', params: { n: String(tick.offsetMs / 1000) } })}
              </span>
            ))}
          </div>
          <span role="columnheader" className="text-right text-[12px] leading-[16px] text-text-muted">
            {m({ key: 'sessionTurns.gantt.think', params: {} })}
          </span>
          <span role="columnheader" className="text-right text-[12px] leading-[16px] text-text-muted">
            {m({ key: 'sessionTurns.gantt.tool', params: {} })}
          </span>
        </div>
        <div className="relative flex flex-col gap-[2px]" role="rowgroup">
          {rows}
        </div>
      </div>
    </div>
  );
}
