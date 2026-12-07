import { ChevronDown, ChevronRight, FileText, RefreshCw, Activity, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { useMessage } from '../../i18n';
import type { DrawerOutboundMsg, TranscriptItemView } from '../../hooks/useSessionDetail';
import { readableKind, parseRuntimeTimestamp } from '../../lib/format';
import type { EventView } from '../../types-events';
import { clockText } from './clock';
import { providerName } from './providerName';
import { retryText } from './retryText';
import {
  CallFailure,
  RawPayload,
  technicalCalls,
  traceClock,
  traceIcon,
  traceKindLabel,
  traceSummary,
  type TechnicalCall,
} from './TranscriptView';
import { BODY, ROW, StepRow as StepView } from './StepView';
import { TABLE_BOX, ValueTable } from './ValueTable';
import { callStep, internalStep, isUsageRow } from './stepModel';
import type { AgentTrace } from './agentTrace';
import { TraceGantt, TraceSummaryText, type TraceUsage } from './TraceGantt';

type MessageRenderer = ReturnType<typeof useMessage>;

export type Step =
  | { kind: 'call'; key: string; timestamp: string | null; call: TechnicalCall }
  | { kind: 'record'; key: string; timestamp: string | null; item: TranscriptItemView; recovered: boolean }
  | { kind: 'internal'; key: string; timestamp: string | null; row: DrawerOutboundMsg };

const STEP_TYPES = new Set([
  'reasoning_summary',
  'context_compacted',
  'patch_applied',
  'web_search_completed',
  'model_retry',
  'unknown',
]);

function timeValue(value: string | null): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

const SETS_RECOVERY = new Set(['model_request', 'token_usage']);

export function buildSteps(items: TranscriptItemView[], internalRows: DrawerOutboundMsg[], m: MessageRenderer): Step[] {
  const calls = technicalCalls(items, m);
  const steps: Step[] = calls.map((call) => ({
    kind: 'call',
    key: `call:${call.key}`,
    timestamp: call.timestamp,
    call,
  }));
  items.forEach((item, index) => {
    if (item.kind === 'tool_call' || item.kind === 'user_message') return;
    const type = item.semantic?.type;
    if (item.kind !== 'agent_message' && type !== undefined && !STEP_TYPES.has(type)) return;
    if (type === 'mcp_tool_completed') return;
    const recovered =
      type === 'model_retry' &&
      items.slice(index + 1).some((later) => {
        const laterType = later.semantic?.type;
        return (
          later.kind === 'tool_call' || later.kind === 'agent_message' || (laterType && SETS_RECOVERY.has(laterType))
        );
      });
    steps.push({ kind: 'record', key: `record:${index}`, timestamp: item.timestamp, item, recovered });
  });
  for (const row of internalRows.filter((candidate) => !isUsageRow(candidate)))
    steps.push({ kind: 'internal', key: `internal:${row.id}`, timestamp: row.timestamp, row });
  return steps.sort((a, b) => timeValue(a.timestamp) - timeValue(b.timestamp));
}

export function processSummary(steps: Step[], m: MessageRenderer): string {
  const calls = steps.filter((step) => step.kind === 'call');
  const failed = calls.filter((step) => step.kind === 'call' && step.call.status === 'failure').length;
  const retries = steps.filter((step) => step.kind === 'record' && step.item.semantic?.type === 'model_retry').length;
  const unknown = calls.filter((step) => step.kind === 'call' && step.call.status === 'unknown').length;
  const parts = [
    m({ key: 'sessionTurns.process.steps', params: { n: steps.length } }),
    calls.length > 0
      ? failed > 0
        ? m({ key: 'sessionTurns.process.toolsSomeFailed', params: { total: calls.length, failed } })
        : unknown > 0
          ? m({ key: 'sessionTurns.process.toolsUnknown', params: { total: calls.length, unknown } })
          : m({ key: 'sessionTurns.process.toolsAllOk', params: { n: calls.length } })
      : null,
    retries > 0 ? m({ key: 'sessionTurns.process.retries', params: { n: retries } }) : null,
  ].filter((part): part is string => part !== null);
  return parts.join(m({ key: 'sessionTurns.usage.clauseSeparator', params: {} }));
}

function StepRow({
  time,
  icon: Icon,
  iconClass = 'text-text-secondary',
  label,
  object,
  trailing,
  body,
  kind,
  callId,
}: {
  time: string;
  icon: LucideIcon;
  iconClass?: string;
  label: string;
  object: ReactNode;
  trailing?: ReactNode;
  body?: ReactNode;
  kind: string;
  callId?: string;
}) {
  return (
    <li className="min-w-0 px-[16px]" data-process-step={kind} data-trace-call-id={callId}>
      <div className={ROW}>
        <time className="w-[64px] shrink-0 font-mono text-[12px] leading-[18px] tabular-nums text-text-muted">
          {time}
        </time>
        <span className="flex w-[96px] shrink-0 items-center gap-[6px] text-[13px] leading-[18px] text-text-secondary">
          <Icon size={14} aria-hidden className={`shrink-0 ${iconClass}`} />
          <span className="min-w-0 truncate" data-row-label>
            {label}
          </span>
        </span>
        <span className="order-last min-w-0 basis-full text-[13px] leading-[18px] text-text [overflow-wrap:anywhere] sm:order-none sm:basis-auto">
          {object}
        </span>
        <span className="ml-auto flex items-center justify-end gap-[8px] text-[12px] leading-[18px] tabular-nums text-text-muted sm:ml-0">
          {trailing}
        </span>
      </div>
      {body ? <div className={BODY}>{body}</div> : null}
    </li>
  );
}

function CallStep({ call }: { call: TechnicalCall }) {
  const m = useMessage();
  const model = callStep(
    {
      name: call.name,
      arguments: call.arguments,
      result: call.result,
      status: call.status,
      durationMs: call.durationMs,
      mcp: call.mcp,
    },
    m,
  );
  const showsError = model.blocks.some((block) => block.t === 'error');
  return (
    <StepView
      kind="call"
      callId={call.key}
      time={traceClock(call.timestamp)}
      model={model}
      extra={call.status === 'failure' && !showsError ? <CallFailure call={call} drawer /> : null}
    />
  );
}

function Mono({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return (
    <span className={`font-mono text-[12px] leading-[18px] ${muted ? 'text-text-muted' : 'text-text'}`}>
      {children}
    </span>
  );
}

function rawOf(item: TranscriptItemView): unknown {
  if (item.raw) {
    try {
      return JSON.parse(item.raw) as unknown;
    } catch {
      return item.raw;
    }
  }
  return item.semantic ?? item.messageData ?? item.text ?? null;
}

function RecordStep({ item, recovered }: { item: TranscriptItemView; recovered: boolean }) {
  const m = useMessage();
  const [raw, setRaw] = useState(false);
  const semantic = item.semantic;
  const time = traceClock(item.timestamp);
  if (semantic?.type === 'model_retry') {
    return (
      <StepRow
        kind="model_retry"
        time={time}
        icon={RefreshCw}
        iconClass="text-warning"
        label={m({ key: 'sessionTurns.process.retry', params: {} })}
        object={retryText(item, m)}
        trailing={recovered ? <span>{m({ key: 'sessionTurns.process.retryOk', params: {} })}</span> : null}
      />
    );
  }
  const unknown = semantic?.type === 'unknown' || (!semantic && item.kind === 'other');
  if (unknown) {
    const recordType = semantic?.type === 'unknown' ? semantic.recordType : '';
    return (
      <StepRow
        kind="unknown"
        time={time}
        icon={FileText}
        label={m({ key: 'sessionTurns.process.other', params: {} })}
        object={
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-[8px]">
            <span>
              {m({ key: 'sessionTurns.process.providerRecord', params: { provider: providerName(item.source) } })}
            </span>
            {recordType ? <Mono muted>{recordType}</Mono> : null}
          </span>
        }
        trailing={
          <button
            type="button"
            aria-pressed={raw}
            onClick={() => setRaw((value) => !value)}
            className="text-[12px] text-accent-text hover:underline"
          >
            {m({ key: 'sessionTurns.process.raw', params: {} })}
          </button>
        }
        body={
          raw ? (
            <RawPayload label={m({ key: 'sessionTurns.process.raw', params: {} })} value={rawOf(item)} />
          ) : (
            <ValueTable value={semantic?.type === 'unknown' ? semantic.data : rawOf(item)} />
          )
        }
      />
    );
  }
  const Icon: LucideIcon = traceIcon(item);
  const text = item.text ?? (semantic?.type === 'reasoning_summary' ? semantic.text : null);
  const detail =
    semantic && 'data' in semantic && semantic.type !== 'context_compacted'
      ? (semantic as { data: unknown }).data
      : null;
  return (
    <StepRow
      kind={semantic?.type ?? item.kind}
      time={time}
      icon={Icon}
      label={traceKindLabel(item, m)}
      object={<span className="line-clamp-2 whitespace-pre-wrap">{text ?? traceSummary(item, m)}</span>}
      body={
        text && (text.includes('\n') || text.length > 160) ? (
          <div className={`${TABLE_BOX} whitespace-pre-wrap py-[8px] text-[13px] leading-[18px]`}>{text}</div>
        ) : detail ? (
          <ValueTable value={detail} />
        ) : null
      }
    />
  );
}

function InternalStep({ row }: { row: DrawerOutboundMsg }) {
  const m = useMessage();
  const model = internalStep(row, m);
  if (!model) return null;
  return <StepView kind="internal" time={traceClock(row.timestamp)} model={model} />;
}

function StepItem({ step }: { step: Step }) {
  if (step.kind === 'call') return <CallStep call={step.call} />;
  if (step.kind === 'record') return <RecordStep item={step.item} recovered={step.recovered} />;
  return <InternalStep row={step.row} />;
}

export function eventClock(occurredAt: string): string {
  const date = parseRuntimeTimestamp(occurredAt);
  return date ? clockText(date, true) : occurredAt;
}

function eventText(event: EventView, m: MessageRenderer): string {
  return [readableKind(event.kind, m), event.summary].filter(Boolean).join(' ');
}

export function EventLine({ event }: { event: EventView }) {
  const m = useMessage();
  return (
    <li className="flex min-w-0 items-baseline gap-[10px] px-[4px]" data-runtime-event={event.id}>
      <span className="mt-[6px] size-[6px] shrink-0 self-start rounded-full bg-text-muted" aria-hidden />
      <time className="shrink-0 font-mono text-[12px] leading-[18px] tabular-nums text-text-muted">
        {eventClock(event.occurredAt)}
      </time>
      <span className="min-w-0 break-words text-[12px] leading-[18px] text-text-secondary">{eventText(event, m)}</span>
    </li>
  );
}

function EventStep({ event }: { event: EventView }) {
  const m = useMessage();
  return (
    <li className="min-w-0 bg-hover px-[16px]" data-runtime-event={event.id} data-process-step="event">
      <div className={ROW}>
        <time className="w-[64px] shrink-0 font-mono text-[12px] leading-[18px] tabular-nums text-text-muted">
          {eventClock(event.occurredAt)}
        </time>
        <span className="flex w-[96px] shrink-0 items-center gap-[6px] text-[13px] leading-[18px] text-text-secondary">
          <Activity size={14} aria-hidden className="shrink-0 text-text-muted" />
          <span className="truncate">{m({ key: 'sessionTurns.process.event', params: {} })}</span>
        </span>
        <span className="order-last min-w-0 basis-full break-words text-[12px] leading-[18px] text-text-secondary sm:order-none sm:basis-auto">
          {eventText(event, m)}
        </span>
        <span />
      </div>
    </li>
  );
}

export function stepRange(steps: Step[]): { from: number; to: number } | null {
  const times = steps.map((step) => timeValue(step.timestamp)).filter((value) => Number.isFinite(value));
  return times.length > 0 ? { from: Math.min(...times), to: Math.max(...times) } : null;
}

const LIST = 'flex min-w-0 flex-col divide-y divide-border rounded-md border border-border bg-surface py-[4px]';

export function StepList({ steps }: { steps: Step[] }) {
  return (
    <ol className={LIST} data-process-steps>
      {steps.map((step) => (
        <StepItem key={step.key} step={step} />
      ))}
    </ol>
  );
}

function StepEntries({ steps, events, className }: { steps: Step[]; events: EventView[]; className: string }) {
  const entries = [
    ...steps.map((step) => ({ at: timeValue(step.timestamp), step, event: null as EventView | null })),
    ...events.map((event) => ({ at: timeValue(event.occurredAt), step: null as Step | null, event })),
  ].sort((a, b) => a.at - b.at);
  return (
    <ol className={className} data-process-steps>
      {entries.map((entry) =>
        entry.step ? (
          <StepItem key={entry.step.key} step={entry.step} />
        ) : (
          <EventStep key={`event:${entry.event!.id}`} event={entry.event!} />
        ),
      )}
    </ol>
  );
}

export function drawableTrace(trace: AgentTrace | null | undefined): AgentTrace | null {
  return trace && trace.rows.some((row) => row.kind !== 'gap') ? trace : null;
}

export function sessionToolList(item: TranscriptItemView): string[] | null {
  const semantic = item.semantic;
  if (semantic?.type !== 'unknown' || semantic.recordType !== 'tools-used') return null;
  const data = semantic.data as Record<string, unknown> | null;
  const tools = data && Array.isArray(data.tools) ? data.tools : null;
  return tools ? tools.filter((tool): tool is string => typeof tool === 'string') : [];
}

function sessionToolsOf(steps: Step[]): string[] | null {
  const lists = steps.flatMap((step) => {
    const list = step.kind === 'record' ? sessionToolList(step.item) : null;
    return list === null ? [] : [list];
  });
  return lists.length > 0 ? lists.reduce((longest, list) => (list.length > longest.length ? list : longest)) : null;
}

const isSessionToolList = (step: Step) => step.kind === 'record' && sessionToolList(step.item) !== null;

function ToolsUsedLine({ tools }: { tools: string[] }) {
  const m = useMessage();
  return (
    <div className="flex min-w-0 gap-[12px]" data-other-record="tools-used">
      <span className={`${OTHER_LABEL} font-mono`}>
        {m({ key: 'sessionTurns.process.toolsUsedRecord', params: {} })}
      </span>
      <span className={OTHER_VALUE}>{m({ key: 'sessionTurns.process.toolsUsed', params: { n: tools.length } })}</span>
    </div>
  );
}

const isReasoning = (step: Step) => step.kind === 'record' && step.item.semantic?.type === 'reasoning_summary';
const reasoningText = (step: Step) =>
  step.kind === 'record'
    ? (step.item.text ?? (step.item.semantic?.type === 'reasoning_summary' ? step.item.semantic.text : null) ?? '')
    : '';

const OTHER_LABEL = 'w-[88px] shrink-0 text-[12px] leading-[18px] text-text-muted';
const OTHER_VALUE = 'min-w-0 text-[12px] leading-[18px] text-text-secondary';

function OtherRecords({ steps }: { steps: Step[] }) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const sessionTools = sessionToolsOf(steps);
  const reasoning = steps.filter(isReasoning);
  const rest = steps.filter((step) => step.kind !== 'call' && !isReasoning(step) && !isSessionToolList(step));
  if (reasoning.length === 0 && rest.length === 0 && sessionTools === null) return null;
  const chars = reasoning.reduce((sum, step) => sum + [...reasoningText(step)].length, 0);
  return (
    <section className="flex min-w-0 flex-col gap-[6px] pt-[12px]" data-other-records>
      <button
        type="button"
        aria-expanded={open}
        data-process-records
        onClick={() => setOpen((value) => !value)}
        className="focus-ring flex w-fit items-center gap-[6px] rounded-xs text-[13px] leading-[18px] text-text-secondary outline-none hover:text-text"
      >
        {open ? (
          <ChevronDown size={10} strokeWidth={2.6} aria-hidden />
        ) : (
          <ChevronRight size={10} strokeWidth={2.6} aria-hidden />
        )}
        {m({ key: 'sessionTurns.process.otherRecords', params: {} })}
      </button>
      {open ? (
        <div className="flex min-w-0 flex-col gap-[6px] pl-[16px]">
          {reasoning.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-[6px]" data-other-record="reasoning">
              <div className="flex min-w-0 gap-[12px]">
                <span className={OTHER_LABEL}>{m({ key: 'sessionTurns.process.reasoningSummary', params: {} })}</span>
                <button
                  type="button"
                  aria-expanded={reasoningOpen}
                  onClick={() => setReasoningOpen((value) => !value)}
                  className={`${OTHER_VALUE} text-left hover:text-text`}
                >
                  {m({ key: 'sessionTurns.process.reasoningCount', params: { n: reasoning.length, chars } })}
                </button>
              </div>
              {reasoningOpen ? (
                <ol className="flex min-w-0 flex-col gap-[6px] pl-[100px]">
                  {reasoning.map((step) => (
                    <li
                      key={step.key}
                      className="whitespace-pre-wrap break-words rounded-xs bg-hover px-[10px] py-[6px] text-[12px] leading-[18px] text-text-secondary"
                    >
                      {reasoningText(step)}
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          ) : null}
          {rest.length > 0 ? (
            <ol className="flex min-w-0 flex-col" data-process-steps>
              {rest.map((step) => (
                <StepItem key={step.key} step={step} />
              ))}
            </ol>
          ) : null}
          {sessionTools !== null ? <ToolsUsedLine tools={sessionTools} /> : null}
        </div>
      ) : null}
    </section>
  );
}

export function TurnProcess({
  steps,
  events,
  trace = null,
  usage = null,
  notes = null,
}: {
  steps: Step[];
  events: EventView[];
  trace?: AgentTrace | null;
  usage?: TraceUsage | null;
  notes?: ReactNode;
}) {
  const m = useMessage();
  const gantt = drawableTrace(trace);
  return (
    <div className="flex min-w-0 flex-col gap-[8px]" data-turn-process>
      <p className="text-[13px] leading-[20px] text-text-secondary" data-process-summary>
        {gantt ? <TraceSummaryText trace={gantt} usage={usage} /> : processSummary(steps, m)}
      </p>
      {notes}
      {gantt ? (
        <div className="flex min-w-0 flex-col" data-process-gantt>
          <TraceGantt trace={gantt} inset={false} />
          <OtherRecords steps={steps} />
        </div>
      ) : steps.length > 0 || events.length > 0 ? (
        <>
          <StepEntries steps={steps.filter((step) => !isSessionToolList(step))} events={events} className={LIST} />
          {sessionToolsOf(steps) !== null ? <ToolsUsedLine tools={sessionToolsOf(steps)!} /> : null}
        </>
      ) : null}
    </div>
  );
}
