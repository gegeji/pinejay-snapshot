import { sessionFailure } from '../../lib/apiError';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { ChevronDown, ChevronRight, Clock, LoaderCircle } from 'lucide-react';
import {
  createContext,
  useContext,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { StepList, TurnProcess, buildSteps, drawableTrace, EventLine, type Step } from './TurnProcess';
import { buildAgentTrace, timeOf, type AgentTrace } from './agentTrace';
import { traceDuration, type TraceUsage } from './TraceGantt';
import { isUsageRow } from './stepModel';
import { TurnModelContent, TurnSettingsAndUsage, type TurnToolCount } from './TurnRecordGroups';
import { TurnDetailDrawer } from './TurnDetailDrawer';
import { TurnSegmentCard, TurnTimeBar, type TurnRetry } from './TurnTimeBar';
import { retryText } from './retryText';
import type { EventView } from '../../types-events';

import { useMessage } from '../../i18n';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';

import { parseRuntimeTimestamp } from '../../lib/format';
const PRODUCT_NAME = 'Pinejay';

type MessageRenderer = ReturnType<typeof useMessage>;
import type {
  ClaudeTraceUnavailableView,
  DrawerInboundMsg,
  DrawerOutboundMsg,
  DrawerProcessingRow,
  DrawerTaskOutcome,
  SessionTranscriptData,
  SessionTurnView,
  SessionUsageData,
  SessionUsageTurn,
  TranscriptItemView,
} from '../../hooks/useSessionDetail';
import { toolCallStatus } from './TranscriptView';
import {
  bindUnboundTrace,
  hasTurnRecords,
  interleaveByTime,
  ruleSections,
  runConditions,
  usageSplit,
  type PreviousTurn,
  type TurnRecordSnapshot,
  type TurnRecordsInput,
  type UsageSplit,
} from './turnRecords';
import { transcriptCallIdentity } from '../../hooks/useSessionDetail';
import { clockText, compactInstant } from './clock';
import { taskPrompt, taskScheduleText } from './taskSchedule';
import { Button } from '../../components/ui/Button';
import { BubbleText } from './BubbleText';
import { AttachmentBlocks } from './MessageAttachments';
import {
  ATTACHMENT_ROW_KINDS,
  deliveryIssue,
  inboundAttachments,
  outboundAttachments,
  type BubbleAttachment,
  type FileAttachment,
} from './bubbleAttachments';
import { Notice, Skeleton } from '../../components/ui/Notice';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';

interface ParsedContent {
  ok: boolean;
  value: unknown;
}

interface VisibleMessage {
  row: DrawerOutboundMsg;
  text: string;
}

interface ConversationTurn {
  inbound: DrawerInboundMsg;
  sender: string | null;
  text: string;
  finalReply: VisibleMessage | null;
  attachments: BubbleAttachment[];
  inboundFiles: FileAttachment[];
  internalRows: DrawerOutboundMsg[];
  traceItems: TranscriptItemView[];
  task: TaskTrigger | null;
  panelOnlyReply: string | null;
}

interface TaskTrigger {
  series: string;
  schedule: MessageRef | null;
  prompt: string;
  outcome: DrawerTaskOutcome | null | undefined;
}

interface StandaloneAgentMessage {
  row: DrawerOutboundMsg;
  text: string | null;
  attachments: BubbleAttachment[];
}

const STATUS_LABELS: Record<string, MessageRef> = {
  processing: message('sessions.reader.status.processing', {}),
  completed: message('sessions.reader.status.completed', {}),
  failed: message('sessions.reader.status.failed', {}),
  crashed: message('sessions.reader.status.crashed', {}),
};

function safeParse(content: string): ParsedContent {
  try {
    return { ok: true, value: JSON.parse(content) as unknown };
  } catch {
    return { ok: false, value: content };
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function chatText(parsed: ParsedContent): string | null {
  if (!parsed.ok) return typeof parsed.value === 'string' ? parsed.value : null;
  const value = record(parsed.value);
  return value && typeof value.text === 'string' && value.text.length > 0 ? value.text : null;
}

function outboundChatText(row: DrawerOutboundMsg, m: MessageRenderer): string | null {
  if (row.content_truncated === 1) return m({ key: 'sessionReading.contentOmitted', params: {} });
  return chatText(safeParse(row.content));
}

function senderName(parsed: ParsedContent): string | null {
  const value = record(parsed.value);
  const sender = record(value?.sender);
  if (typeof sender?.display_name === 'string') return sender.display_name;
  if (typeof value?.sender === 'string') return value.sender;
  const author = record(value?.author);
  return typeof author?.fullName === 'string'
    ? author.fullName
    : typeof author?.userName === 'string'
      ? author.userName
      : null;
}

function deliveryStatusLabel(status: string | null | undefined): MessageRef | string | null {
  if (!status) return null;
  const labels: Record<string, MessageRef> = {
    delivered: message('sessions.reader.delivery.delivered', {}),
    retrying: message('sessions.reader.delivery.retrying', {}),
    cancelled: message('sessions.reader.delivery.cancelled', {}),
    blocked: message('sessions.reader.delivery.blocked', {}),
    failed: message('sessions.reader.delivery.failed', {}),
  };
  return labels[status] ?? status;
}

function timestampValue(timestamp: string): number {
  return parseRuntimeTimestamp(timestamp)?.getTime() ?? Number.POSITIVE_INFINITY;
}

function latestInboundAtOrBefore(rows: DrawerInboundMsg[], timestamp: string): DrawerInboundMsg | null {
  const target = timestampValue(timestamp);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (timestampValue(rows[index].timestamp) <= target) return rows[index];
  }
  return null;
}

function traceBindingKey(item: TranscriptItemView): string | null {
  if (item.kind !== 'user_message' || item.semantic?.type !== 'message_envelope') return null;
  return item.semantic.messageId;
}

function splitTraceByInbound(
  inbound: DrawerInboundMsg[],
  items: TranscriptItemView[],
): { byInbound: Map<string, TranscriptItemView[]>; unbound: TranscriptItemView[] } {
  const inboundByEnvelope = new Map<string, string>();
  for (const row of inbound) {
    inboundByEnvelope.set(row.id, row.id);
    if (row.seq !== null && row.seq !== undefined) inboundByEnvelope.set(String(row.seq), row.id);
  }

  const byInbound = new Map<string, TranscriptItemView[]>();
  const unbound: TranscriptItemView[] = [];
  const providerBindings = new Map<string, string>();
  const scope = (item: TranscriptItemView) => `${item.source ?? ''}:${item.providerTurnId}`;
  for (const item of items) {
    const binding = traceBindingKey(item);
    const match = binding ? inboundByEnvelope.get(binding) : null;
    if (item.providerTurnId && match) providerBindings.set(scope(item), match);
  }
  let activeInboundId: string | null = null;
  let prefix: TranscriptItemView[] = [];

  for (const item of items) {
    if (item.providerTurnId) {
      const match = providerBindings.get(scope(item));
      if (match) byInbound.set(match, [...(byInbound.get(match) ?? []), item]);
      else unbound.push(item);
      continue;
    }
    if (item.semantic?.type === 'session_metadata') {
      unbound.push(...prefix, item);
      prefix = [];
      activeInboundId = null;
      continue;
    }
    if (item.semantic?.type === 'turn_started') {
      if (prefix.length > 0) unbound.push(...prefix);
      activeInboundId = null;
      prefix = [item];
      continue;
    }
    const binding = traceBindingKey(item);
    const matchedInboundId = binding ? (inboundByEnvelope.get(binding) ?? null) : null;
    if (binding && !matchedInboundId) {
      unbound.push(...prefix);
      prefix = [];
      activeInboundId = null;
    }
    if (matchedInboundId) {
      activeInboundId = matchedInboundId;
      const target = byInbound.get(activeInboundId) ?? [];
      if (prefix.length > 0) {
        target.push(...prefix);
        prefix = [];
      }
      target.push(item);
      byInbound.set(activeInboundId, target);
      continue;
    }
    if (activeInboundId) {
      const target = byInbound.get(activeInboundId) ?? [];
      target.push(item);
      byInbound.set(activeInboundId, target);
    } else {
      prefix.push(item);
    }
  }
  unbound.push(...prefix);
  return { byInbound, unbound };
}

function transcriptSlice(data: SessionTranscriptData, items: TranscriptItemView[]): SessionTranscriptData {
  return { ...data, items, skipped: { encryptedReasoning: 0 }, hasMore: false, nextCursor: null };
}

export type TurnMetaView = Pick<SessionTurnView, 'number' | 'mergedInto' | 'trace' | 'usage'>;

function lastAgentMessage(items: TranscriptItemView[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const text = items[index].kind === 'agent_message' ? items[index].text?.trim() : undefined;
    if (text) return text;
  }
  return null;
}

function taskOutcomeChip(outcome: DrawerTaskOutcome | null | undefined): { label: MessageRef; tone: StatusTone } {
  if (!outcome || outcome.status === 'unknown')
    return { label: message('sessions.reader.task.outcome.unrecorded', {}), tone: 'idle' };
  if (outcome.status === 'failed') return { label: message('sessions.reader.task.outcome.failed', {}), tone: 'danger' };
  if (outcome.status === 'cancelled')
    return { label: message('sessions.reader.task.outcome.cancelled', {}), tone: 'idle' };
  if (outcome.empty) return { label: message('sessions.reader.task.outcome.noOutput', {}), tone: 'warning' };
  return { label: message('sessions.reader.task.outcome.completed', {}), tone: 'positive' };
}

function taskOutcomeFacts(outcome: DrawerTaskOutcome | null | undefined, m: MessageRenderer): string[] {
  if (!outcome) return [];
  return [
    outcome.filesChanged > 0
      ? m({ key: 'sessions.reader.task.filesChanged', params: { n: outcome.filesChanged } })
      : null,
    outcome.messagesSent > 0
      ? m({ key: 'sessions.reader.task.messagesSent', params: { n: outcome.messagesSent } })
      : null,
  ].filter((fact): fact is string => fact !== null);
}

const PROMPT_PREVIEW_LINES = 6;

function TaskTriggerCard({
  task,
  timestamp,
  meta,
  noDelivery,
}: {
  task: TaskTrigger;
  timestamp: string;
  meta: ReactNode;
  noDelivery: boolean;
}) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const [whole, setWhole] = useState(false);
  const lines = task.prompt.split('\n');
  const cut = !whole && lines.length > PROMPT_PREVIEW_LINES;
  const base = task.schedule
    ? m({ key: 'sessions.reader.task.labelWithSchedule', params: { schedule: m(task.schedule) } })
    : m({ key: 'sessions.reader.task.label', params: {} });
  const label = noDelivery ? m({ key: 'sessions.reader.task.withNoDelivery', params: { label: base } }) : base;
  return (
    <div className="flex min-w-0 flex-col items-end gap-[4px]" data-message-role="task">
      <div className={META_LINE}>
        <Clock size={12} aria-hidden />
        <span>{label}</span>
        <time className="tabular-nums">{turnClock(timestamp, m)}</time>
        {meta}
      </div>
      <div className="flex max-w-[min(100%,640px)] flex-wrap items-center gap-x-[10px] gap-y-[6px] rounded-md border border-dashed border-border-strong px-[12px] py-[8px]">
        <span className="text-mono break-all text-text">{task.series}</span>
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open
            ? m({ key: 'sessions.reader.task.hidePrompt', params: {} })
            : m({ key: 'sessions.reader.task.showPrompt', params: {} })}
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        </Button>
      </div>
      {open ? (
        <div
          data-task-prompt
          className="flex w-full max-w-[640px] flex-col gap-[8px] rounded-md border border-border bg-inset px-[14px] py-[10px]"
        >
          <p className="text-[12px] font-semibold leading-[16px] text-text">
            {m({ key: 'sessions.reader.task.promptTitle', params: {} })}
          </p>
          <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[18px] text-text-secondary">
            {cut ? lines.slice(0, PROMPT_PREVIEW_LINES).join('\n') : task.prompt}
          </pre>
          {cut ? (
            <button
              type="button"
              onClick={() => setWhole(true)}
              className="w-fit text-meta text-accent-text hover:underline"
            >
              {m({ key: 'sessions.reader.task.showAllLines', params: { n: lines.length } })}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RunPrompt({ label, timestamp, prompt }: { label: string; timestamp: string; prompt: string }) {
  const m = useMessage();
  return (
    <div className="flex min-w-0 flex-col gap-[6px]" data-message-role="task" data-run-prompt>
      <div className={META_LINE}>
        <span>{label}</span>
        <time className="tabular-nums">{turnClock(timestamp, m)}</time>
      </div>
      <p className="max-w-[min(100%,640px)] whitespace-pre-wrap break-words rounded-md bg-hover px-[14px] py-[10px] text-[13px] leading-[20px] text-text-secondary">
        {prompt}
      </p>
    </div>
  );
}

function buildTurns(
  inbound: DrawerInboundMsg[],
  outbound: DrawerOutboundMsg[],
  transcript: SessionTranscriptData | null,
  m: MessageRenderer,
  turnMeta: ReadonlyMap<string, TurnMetaView> | null = null,
  hostUnbound: TranscriptItemView[] = [],
  hasEarlierTurns = false,
): {
  turns: ConversationTurn[];
  standaloneMessages: StandaloneAgentMessage[];
  unboundOutbound: DrawerOutboundMsg[];
  unboundTrace: TranscriptItemView[];
} {
  const orderedInbound = [...inbound].sort((a, b) => timestampValue(a.timestamp) - timestampValue(b.timestamp));
  const inboundIds = new Set(orderedInbound.map((row) => row.id));
  const outboundByInbound = new Map<string, DrawerOutboundMsg[]>();
  const standaloneMessages: StandaloneAgentMessage[] = [];
  const unboundOutbound: DrawerOutboundMsg[] = [];

  for (const row of outbound) {
    if (isUsageRow(row)) continue;
    if (row.in_reply_to && inboundIds.has(row.in_reply_to)) {
      const rows = outboundByInbound.get(row.in_reply_to) ?? [];
      rows.push(row);
      outboundByInbound.set(row.in_reply_to, rows);
      continue;
    }
    const chronologicalOwner =
      row.kind === 'chronicle_command' || ATTACHMENT_ROW_KINDS.has(row.kind)
        ? latestInboundAtOrBefore(orderedInbound, row.timestamp)
        : null;
    if (!chronologicalOwner) {
      const attachments = outboundAttachments(row);
      const text = row.kind === 'chat' || row.kind === 'chat-sdk' ? outboundChatText(row, m) : null;
      if (text !== null || attachments.length > 0) standaloneMessages.push({ row, text, attachments });
      else unboundOutbound.push(row);
      continue;
    }
    const rows = outboundByInbound.get(chronologicalOwner.id) ?? [];
    rows.push(row);
    outboundByInbound.set(chronologicalOwner.id, rows);
  }

  let trace: { byInbound: Map<string, TranscriptItemView[]>; unbound: TranscriptItemView[] };
  if (turnMeta) {
    const placed = bindUnboundTrace(
      orderedInbound.map((row) => ({
        id: row.id,
        timestamp: row.timestamp,
        mergedInto: turnMeta.get(row.id)?.mergedInto ?? null,
      })),
      hostUnbound,
      hasEarlierTurns,
      orderedInbound.flatMap((row) => turnMeta.get(row.id)?.trace.items ?? []),
    );
    trace = {
      byInbound: new Map(
        orderedInbound.map((row) => [
          row.id,
          interleaveByTime(turnMeta.get(row.id)?.trace.items ?? [], placed.byTurn.get(row.id) ?? []),
        ]),
      ),
      unbound: placed.remaining,
    };
  } else {
    trace = splitTraceByInbound(orderedInbound, transcript?.items ?? []);
  }
  const turns = orderedInbound.map((row): ConversationTurn => {
    const parsedInbound = safeParse(row.content);
    const outboundRows = [...(outboundByInbound.get(row.id) ?? [])].sort(
      (a, b) => timestampValue(a.timestamp) - timestampValue(b.timestamp),
    );
    const visibleReplies: VisibleMessage[] = [];
    const attachments: BubbleAttachment[] = [];
    const internalRows: DrawerOutboundMsg[] = [];
    for (const outboundRow of outboundRows) {
      const rowAttachments = outboundAttachments(outboundRow);
      attachments.push(...rowAttachments);
      const text =
        outboundRow.kind === 'chat' || outboundRow.kind === 'chat-sdk' ? outboundChatText(outboundRow, m) : null;
      if (text !== null) visibleReplies.push({ row: outboundRow, text });
      else if (rowAttachments.length === 0) internalRows.push(outboundRow);
    }
    const traceItems = trace.byInbound.get(row.id) ?? [];
    const task: TaskTrigger | null =
      row.kind === 'task'
        ? {
            series: row.series_id ?? row.id,
            schedule: taskScheduleText(row.recurrence),
            prompt: taskPrompt(row.content),
            outcome: row.taskOutcome,
          }
        : null;
    return {
      inbound: row,
      sender: senderName(parsedInbound),
      text: chatText(parsedInbound) ?? row.content,
      finalReply: visibleReplies.at(-1) ?? null,
      attachments,
      inboundFiles: inboundAttachments(row),
      internalRows,
      traceItems,
      task,
      panelOnlyReply: task && visibleReplies.length === 0 ? lastAgentMessage(traceItems) : null,
    };
  });
  return { turns, standaloneMessages, unboundOutbound, unboundTrace: trace.unbound };
}

const UNAVAILABLE_KEYS = {
  claude_unreadable: 'sessionTurns.trace.claudeUnreadable',
  claude_unattributed: 'sessionTurns.trace.claudeUnattributed',
} as const;

function TracePending({
  loading,
  error,
  loaded,
  unavailable = null,
}: {
  loading: boolean;
  error: Error | null;
  loaded: boolean;
  unavailable?: ClaudeTraceUnavailableView | null;
}) {
  const m = useMessage();
  if (loading)
    return (
      <Skeleton
        groups={[[200, 120]]}
        label={m({ key: 'sessionReading.traceLoading', params: {} })}
        className="rounded-md border border-border bg-surface p-[16px]"
      />
    );
  if (error)
    return (
      <Notice tone="error" title={m({ key: 'sessionReading.traceFailed', params: {} })}>
        <span className="block break-words">
          {m(sessionFailure(error, productFailure('session_trace_read_failed', {})).message)}
        </span>
        <span className="mt-[2px] block text-text-secondary">
          {m({ key: 'sessionReading.traceRetryHint', params: {} })}
        </span>
      </Notice>
    );
  return (
    <p className="rounded-md bg-surface px-[16px] py-[12px] text-row text-text-muted">
      {m({
        key: !loaded
          ? 'sessionReading.traceUnloaded'
          : unavailable
            ? UNAVAILABLE_KEYS[unavailable]
            : 'sessionTurns.trace.none',
        params: {},
      })}
    </p>
  );
}

function compactNumber(value: number): string {
  if (Math.abs(value) < 1000) return String(value);
  if (Math.abs(value) < 1_000_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

function elapsedText(startedAt: string, m: MessageRenderer): string {
  const started = parseRuntimeTimestamp(startedAt)?.getTime();
  if (started === undefined) return m({ key: 'sessionReading.elapsedUnknown', params: {} });
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  if (seconds < 60) return m({ key: 'sessionReading.elapsedSeconds', params: { n: seconds } });
  return m({
    key: 'sessionReading.elapsedMinutes',
    params: { minutes: Math.floor(seconds / 60), seconds: seconds % 60 },
  });
}

function usageForTurn(inbound: DrawerInboundMsg, usage: SessionUsageData | null): SessionUsageTurn | null {
  const turnId = inbound.turn_id;
  if (!turnId) return null;
  const rows = [
    ...new Map(
      (usage?.turns ?? []).filter((turn) => turn.turnId === turnId).map((turn) => [turn.usageUuid, turn]),
    ).values(),
  ];
  if (rows.length === 0) return null;
  const modelIds = [
    ...new Set(rows.flatMap((row) => (row.modelIds?.length ? row.modelIds : row.modelId ? [row.modelId] : []))),
  ];
  const sum = (key: 'tokensIn' | 'tokensOut' | 'costUsd' | 'cacheReadTokens' | 'cacheWriteTokens') =>
    rows.every((row) => row[key] !== null && row[key] !== undefined)
      ? rows.reduce((total, row) => total + row[key]!, 0)
      : null;
  return {
    ...rows[0],
    provider: new Set(rows.map((row) => row.provider)).size === 1 ? rows[0].provider : null,
    modelIds,
    modelId: modelIds.join(' + ') || null,
    tokensIn: sum('tokensIn'),
    tokensOut: sum('tokensOut'),
    cacheReadTokens: sum('cacheReadTokens'),
    cacheWriteTokens: sum('cacheWriteTokens'),
    costUsd: sum('costUsd'),
    costEstimated: rows.some((row) => row.costEstimated),
  };
}

function hostToolItems(inbound: DrawerInboundMsg): TranscriptItemView[] {
  return (inbound.turnEvidence?.tools ?? []).map((tool) => ({
    id: tool.id,
    source: 'chronicle',
    kind: 'tool_call',
    timestamp: tool.startedAt,
    tool: {
      name: tool.name,
      callId: tool.id,
      arguments: JSON.stringify(tool.input),
      argumentsValue: tool.input,
      output: tool.output === null ? null : JSON.stringify(tool.output),
      outputValue: tool.output,
      status: tool.status,
    },
  }));
}

interface SummaryUsage {
  provider: string | null;
  modelId: string | null;
  split: UsageSplit;
}

function joinedModels(ids: Array<string | null | undefined>): string | null {
  return [...new Set(ids.filter((id): id is string => Boolean(id)))].join(' + ') || null;
}

function summaryUsageFromTurn(meta: TurnMetaView): SummaryUsage | null {
  const split = usageSplit(meta.usage);
  if (!split) return null;
  const providers = new Set(meta.usage.map((row) => row.provider));
  return {
    provider: providers.size === 1 ? meta.usage[0].provider : null,
    modelId: joinedModels(meta.usage.map((row) => row.modelId)),
    split,
  };
}

function summaryUsageFromLedger(row: SessionUsageTurn | null): SummaryUsage | null {
  if (!row) return null;
  const input = row.tokensIn;
  const cacheRead = row.cacheReadTokens ?? null;
  const cacheWrite = row.cacheWriteTokens ?? null;
  const cacheKnown = cacheRead !== null || cacheWrite !== null;
  return {
    provider: row.provider,
    modelId: row.modelId,
    split: {
      newInput: input !== null && cacheKnown ? Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0)) : null,
      cacheRead,
      cacheWrite,
      output: row.tokensOut,
      reasoning: null,
      total: input === null && row.tokensOut === null ? null : (input ?? 0) + (row.tokensOut ?? 0),
      costUsd: row.costUsd,
      costEstimated: row.costEstimated,
      recordedAt: row.createdAt,
    },
  };
}

interface TechnicalSummary {
  model: string;
  tokens: string[];
  duration: string | null;
  tools: string;
  cost: string;
}

function tokenFacts(usage: SummaryUsage | null, m: MessageRenderer): string[] {
  const split = usage?.split ?? null;
  if (!split || split.total === null) return [m({ key: 'sessionReading.tokensUnknown', params: {} })];
  const unknown = m({ key: 'sessionReading.unknown', params: {} });
  const { newInput, cacheRead, cacheWrite, output } = split;
  return [
    m({
      key: 'sessionReading.tokenNewInput',
      params: { value: newInput === null ? unknown : compactNumber(newInput) },
    }),
    ...(cacheRead !== null
      ? [m({ key: 'sessionReading.tokenCacheRead', params: { value: compactNumber(cacheRead) } })]
      : []),
    ...(cacheWrite ? [m({ key: 'sessionReading.tokenCacheWrite', params: { value: compactNumber(cacheWrite) } })] : []),
    m({ key: 'sessionReading.tokenOutput', params: { value: output === null ? unknown : compactNumber(output) } }),
  ];
}

function toolsFact(
  trace: AgentTrace | null,
  calls: Map<string, 'success' | 'failure' | 'unknown'>,
  recordsRead: boolean,
  m: MessageRenderer,
): string {
  if (trace) {
    const s = trace.summary;
    const separator = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
    const unknown = trace.rows.flatMap((row) =>
      row.kind === 'step' ? row.calls.filter((call) => call.otherRun === null && call.status === 'unknown') : [],
    ).length;
    const base =
      s.calls === 0
        ? m({ key: 'sessionReading.zeroTools', params: {} })
        : s.failures > 0
          ? m({ key: 'sessionTurns.process.toolsSomeFailed', params: { total: s.calls, failed: s.failures } })
          : unknown > 0
            ? m({ key: 'sessionTurns.process.toolsUnknown', params: { total: s.calls, unknown } })
            : m({ key: 'sessionTurns.process.toolsAllOk', params: { n: s.calls } });
    return s.retries > 0
      ? `${base}${separator}${m({ key: 'sessionTurns.process.retries', params: { n: s.retries } })}`
      : base;
  }
  if (calls.size > 0) {
    const successCount = [...calls.values()].filter((status) => status === 'success').length;
    const pendingCount = [...calls.values()].filter((status) => status === 'unknown').length;
    return pendingCount === calls.size
      ? m({ key: 'sessionReading.recordedTools', params: { total: calls.size } }) +
          m({ key: 'sessionReading.pendingTools', params: { n: pendingCount } })
      : m({ key: 'sessionReading.tools', params: { success: successCount, total: calls.size } }) +
          (pendingCount > 0 ? m({ key: 'sessionReading.pendingTools', params: { n: pendingCount } }) : '');
  }
  return recordsRead
    ? m({ key: 'sessionReading.zeroTools', params: {} })
    : m({ key: 'sessionReading.toolsUnknown', params: {} });
}

function technicalSummary(
  items: TranscriptItemView[],
  usage: SummaryUsage | null,
  m: MessageRenderer,
  evidenceModel: string | null,
  evidenceLatencyMs: number | null,
  trace: AgentTrace | null,
  recordsRead: boolean,
): TechnicalSummary {
  let model: string | null = usage?.modelId ?? evidenceModel;
  let completion: Extract<NonNullable<TranscriptItemView['semantic']>, { type: 'turn_completed' }> | null = null;
  const calls = new Map<string, 'success' | 'failure' | 'unknown'>();

  for (const [index, item] of items.entries()) {
    const semantic = item.semantic;
    if (!usage?.modelId && !evidenceModel && semantic?.type === 'turn_context' && semantic.model)
      model = semantic.model;
    if (!usage?.modelId && !evidenceModel && semantic?.type === 'thread_settings' && semantic.model)
      model = semantic.model;
    if (semantic?.type === 'turn_completed') completion = semantic;
    if (item.kind === 'tool_call' && item.tool) {
      calls.set(transcriptCallIdentity(item, `provider:${index}`), toolCallStatus(item.tool));
    }
    if (semantic?.type === 'mcp_tool_completed') {
      const key = transcriptCallIdentity(item, `mcp:${index}`);
      const previous = calls.get(key);
      if (!previous || previous === 'unknown' || semantic.status === 'failure') calls.set(key, semantic.status);
    }
  }

  const durationMs =
    completion?.durationMs !== null && completion?.durationMs !== undefined
      ? completion.durationMs
      : evidenceLatencyMs !== null
        ? evidenceLatencyMs
        : (trace?.summary.totalMs ?? null);
  const costUsd = usage?.split.costUsd ?? null;
  const cost =
    costUsd === null
      ? m({ key: 'sessionReading.costUnknown', params: {} })
      : m({
          key: usage!.split.costEstimated ? 'sessionReading.costAbout' : 'sessionReading.costExact',
          params: { value: costUsd.toFixed(costUsd > 0 && costUsd < 0.01 ? 4 : 2) },
        });

  return {
    model: model ?? m({ key: 'sessionReading.modelUnknown', params: {} }),
    tokens: tokenFacts(usage, m),
    duration:
      durationMs === null
        ? null
        : m({ key: 'sessionTurns.drawer.duration', params: { d: traceDuration(durationMs, m) } }),
    tools: toolsFact(trace, calls, recordsRead, m),
    cost,
  };
}

function traceUsageOf(usage: SummaryUsage): TraceUsage {
  const { newInput, cacheRead, cacheWrite, output, costUsd, costEstimated } = usage.split;
  return {
    model: usage.modelId,
    tokensIn: newInput === null ? null : newInput + (cacheRead ?? 0) + (cacheWrite ?? 0),
    tokensOut: output,
    costUsd,
    costEstimated,
  };
}

interface TurnDetail {
  summary: TechnicalSummary;
  steps: Step[];
  events: EventView[];
  trace: AgentTrace | null;
  traceUsage: TraceUsage | null;
  retries: TurnRetry[];
  records: TurnRecordsInput | null;
  tools: TurnToolCount | null;
  hasDetail: boolean;
  pending: ReactNode;
}

function turnDetailOf({
  traceData,
  internalRows,
  usage,
  m,
  evidenceModel = null,
  evidenceLatencyMs = null,
  toolCount,
  toolsTruncated = false,
  records = null,
  traceLoaded = false,
  events = [],
  replyText = null,
  turnStart = null,
  trigger = 'message',
  pending = null,
}: {
  traceData: SessionTranscriptData | null;
  internalRows: DrawerOutboundMsg[];
  usage: SummaryUsage | null;
  m: MessageRenderer;
  evidenceModel?: string | null;
  evidenceLatencyMs?: number | null;
  toolCount?: number | null;
  toolsTruncated?: boolean;
  records?: TurnRecordsInput | null;
  traceLoaded?: boolean;
  events?: EventView[];
  replyText?: string | null;
  turnStart?: string | null;
  trigger?: 'schedule' | 'message';
  pending?: ReactNode;
}): TurnDetail {
  const shown = (traceData?.items ?? []).filter((item) => item.kind !== 'user_message');
  const lastAgent = shown.map((item) => item.kind).lastIndexOf('agent_message');
  const duplicatesReply = lastAgent >= 0 && replyText !== null && shown[lastAgent].text?.trim() === replyText.trim();
  const traceItems = duplicatesReply ? shown.filter((_, index) => index !== lastAgent) : shown;
  const steps: Step[] = buildSteps(traceItems, internalRows, m);
  const built =
    traceData && traceData.items.length > 0
      ? buildAgentTrace({
          items: traceData.items,
          start: timeOf(turnStart),
          trigger,
          usageAt: timeOf(usage?.split.recordedAt),
          events: events.flatMap((event) => {
            const at = timeOf(event.occurredAt);
            return at === null ? [] : [{ at, kind: event.kind, summary: event.summary, id: event.id }];
          }),
        })
      : null;
  const trace = drawableTrace(built);
  const summary = technicalSummary(
    traceItems,
    usage,
    m,
    evidenceModel,
    evidenceLatencyMs,
    trace,
    traceLoaded || shown.length > 0,
  );
  if (toolCount === 0 && !toolsTruncated) summary.tools = m({ key: 'sessionReading.zeroTools', params: {} });
  else if (toolsTruncated && toolCount !== undefined && toolCount !== null)
    summary.tools = m({ key: 'sessionReading.recordedTools', params: { total: toolCount } });
  const retries: TurnRetry[] = steps.flatMap((step) => {
    if (step.kind !== 'record' || step.item.semantic?.type !== 'model_retry') return [];
    const at = timeOf(step.item.timestamp);
    if (at === null) return [];
    const next = traceItems
      .map((item) => timeOf(item.timestamp))
      .filter((time): time is number => time !== null && time > at)
      .sort((a, b) => a - b)[0];
    return [
      {
        key: `retry:${step.key}`,
        span: { from: at, to: next ?? at },
        text: retryText(step.item, m),
        recovered: step.recovered,
      },
    ];
  });
  return {
    summary,
    steps,
    events,
    trace,
    traceUsage: usage ? traceUsageOf(usage) : null,
    retries,
    records,
    tools: trace ? { calls: trace.summary.calls, failures: trace.summary.failures } : null,
    hasDetail: Boolean(trace) || steps.length > 0 || events.length > 0 || records !== null || pending !== null,
    pending,
  };
}

const TurnDrawerContext = createContext<{ openTurn: string | null; select: (id: string | null) => void } | null>(null);

function TurnDrawerScope({ children }: { children: ReactNode }) {
  const [openTurn, select] = useState<string | null>(null);
  return <TurnDrawerContext.Provider value={{ openTurn, select }}>{children}</TurnDrawerContext.Provider>;
}

function TurnAnswer({ turnId, children }: { turnId: string; children: ReactNode }) {
  const drawerOpen = useContext(TurnDrawerContext)?.openTurn === turnId;
  return (
    <div
      className={`flex min-w-0 flex-col items-start gap-[6px]${drawerOpen ? ' -mx-[12px] rounded-md bg-nav-current px-[12px] py-[10px]' : ''}`}
      data-message-role="agent"
      data-turn-open={drawerOpen ? '' : undefined}
    >
      {children}
    </div>
  );
}

function TurnSummaryRow({
  detail,
  number,
  processing,
  currentTool,
  turnStart,
  extraFacts = [],
  segment,
  onSegment,
  drawerId,
}: {
  detail: TurnDetail;
  number: number | null;
  processing: boolean;
  currentTool: { tool: string; startedAt: string; declaredTimeoutMs: number | null } | null;
  turnStart: string | null;
  extraFacts?: string[];
  segment: string | null;
  onSegment: (key: string | null) => void;
  drawerId?: string;
}) {
  const m = useMessage();
  const drawer = useContext(TurnDrawerContext);
  const open = drawerId !== undefined && drawer?.openTurn === drawerId;
  const onOpen = drawerId && drawer ? () => drawer.select(drawerId) : null;
  const { summary, trace } = detail;
  if (processing) {
    const steps = trace?.summary.steps ?? 0;
    const text = currentTool
      ? steps > 0
        ? m({ key: 'sessionTurns.drawer.processing', params: { n: steps, tool: currentTool.tool } })
        : m({ key: 'sessionTurns.drawer.processingTool', params: { tool: currentTool.tool } })
      : steps > 0
        ? m({ key: 'sessionTurns.drawer.processingStep', params: { n: steps } })
        : m({ key: 'sessionTurns.drawer.processingPlain', params: {} });
    const since = currentTool?.startedAt ?? turnStart;
    return (
      <div data-turn-technical-summary className="flex w-full min-w-0 flex-col gap-[8px]">
        <p
          data-processing-detail
          role="status"
          aria-label={m({ key: 'sessions.reader.processingAria', params: {} })}
          className="flex min-w-0 flex-wrap items-center gap-x-[8px] gap-y-[4px] text-[12px] leading-[16px]"
        >
          <span aria-hidden className="size-[8px] shrink-0 rounded-full bg-positive" />
          <span className="text-text-secondary">{text}</span>
          <span className="tabular-nums text-text-muted">
            {since ? elapsedText(since, m) : m({ key: 'sessionReading.processingDurationUnknown', params: {} })}
          </span>
          {onOpen ? (
            <button
              type="button"
              onClick={onOpen}
              aria-haspopup="dialog"
              aria-expanded={open}
              data-process-toggle
              data-turn-watch
              className={DETAILS_LINK}
            >
              {m({ key: 'sessionTurns.drawer.watch', params: {} })}
            </button>
          ) : null}
        </p>
      </div>
    );
  }
  return (
    <div data-turn-technical-summary className="flex w-full min-w-0 flex-col gap-[8px]">
      <div className={`${SUMMARY_LINE} text-text-muted`}>
        {number !== null ? (
          <span data-technical-chip="turn">{m({ key: 'sessionTurns.turn.number', params: { n: number } })}</span>
        ) : null}
        <span data-technical-chip="model">{summary.model}</span>
        <span data-technical-chip="tokens" className={SUMMARY_GROUP}>
          {summary.tokens.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
        </span>
        <span data-technical-chip="cost">{summary.cost}</span>
        {summary.duration ? <span data-technical-chip="duration">{summary.duration}</span> : null}
        <span data-technical-chip="tools">{summary.tools}</span>
        {extraFacts.map((fact) => (
          <span key={fact} data-technical-chip="task-outcome">
            {fact}
          </span>
        ))}
        {trace ? <TurnTimeBar trace={trace} retries={detail.retries} selected={segment} onSelect={onSegment} /> : null}
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            aria-haspopup="dialog"
            aria-expanded={open}
            data-process-toggle
            data-turn-details
            className={DETAILS_LINK}
          >
            {m({ key: 'sessionTurns.drawer.open', params: {} })}
          </button>
        ) : null}
      </div>
      {trace && segment ? (
        <TurnSegmentCard trace={trace} retries={detail.retries} segmentKey={segment} onClose={() => onSegment(null)} />
      ) : null}
    </div>
  );
}

function TurnProcessTab({ detail }: { detail: TurnDetail }) {
  if (detail.steps.length === 0 && detail.events.length === 0 && !detail.trace) return <>{detail.pending}</>;
  return (
    <TurnProcess
      steps={detail.steps}
      events={detail.events}
      trace={detail.trace}
      usage={detail.traceUsage}
      notes={detail.pending}
    />
  );
}

function turnRangeText(startedAt: string, end: number | null, m: MessageRenderer): string | null {
  const start = parseRuntimeTimestamp(startedAt);
  if (!start) return null;
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const pad = (value: number) => String(value).padStart(2, '0');
  const day =
    start.toDateString() === now.toDateString()
      ? m({ key: 'sessionTurns.drawer.today', params: {} })
      : start.toDateString() === yesterday.toDateString()
        ? m({ key: 'sessionTurns.drawer.yesterday', params: {} })
        : `${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
  const to = end !== null && Number.isFinite(end) && end > start.getTime() ? new Date(end) : start;
  return m({
    key: 'sessionTurns.drawer.range',
    params: { day, from: clockText(start, true), to: clockText(to, true) },
  });
}

function TurnDrawerFor({
  turns,
}: {
  turns: Array<{ id: string; number: number | null; range: string | null; detail: TurnDetail }>;
}) {
  const m = useMessage();
  const { openTurn, select: onOpen } = useContext(TurnDrawerContext)!;
  const index = turns.findIndex((turn) => turn.id === openTurn);
  const current = index >= 0 ? turns[index] : null;
  const previous = index > 0 ? turns[index - 1] : null;
  const next = index >= 0 && index < turns.length - 1 ? turns[index + 1] : null;
  return (
    <TurnDetailDrawer
      open={current !== null}
      onClose={() => onOpen(null)}
      turnId={current?.id ?? null}
      title={
        current?.number !== null && current?.number !== undefined
          ? m({ key: 'sessionTurns.turn.number', params: { n: current.number } })
          : m({ key: 'sessionTurns.drawer.untitled', params: {} })
      }
      range={current?.range ?? null}
      onPrevious={previous ? () => onOpen(previous.id) : null}
      onNext={next ? () => onOpen(next.id) : null}
      process={current ? <TurnProcessTab key={current.id} detail={current.detail} /> : null}
      settings={
        current ? (
          <TurnSettingsAndUsage key={current.id} input={current.detail.records} tools={current.detail.tools} />
        ) : null
      }
      content={current ? <TurnModelContent key={current.id} input={current.detail.records} /> : null}
    />
  );
}

const DETAILS_LINK =
  'focus-ring shrink-0 rounded-xs text-[12px] leading-[16px] text-accent-text outline-none hover:underline';

const SUMMARY_LINE =
  'text-meta flex min-w-0 flex-wrap items-baseline gap-x-[12px] gap-y-[4px] break-words tabular-nums';
const SUMMARY_GROUP = 'contents';
const USER_BUBBLE =
  'text-body flex max-w-[min(100%,640px)] flex-col gap-[10px] break-words rounded-md bg-hover px-[14px] py-[9px] text-text max-md:max-w-[min(100%,310px)]';
const AGENT_BUBBLE =
  'text-body flex max-w-[min(100%,640px)] flex-col gap-[10px] break-words rounded-md border border-border bg-surface px-[14px] text-text max-md:max-w-[min(100%,310px)]';
const agentBubbleClass = (text: string) =>
  `${AGENT_BUBBLE} ${/\n/.test(text.trim()) ? 'w-full py-[12px]' : 'py-[9px]'}`;
const META_LINE = 'text-meta flex min-w-0 flex-wrap items-center gap-x-[8px] gap-y-[4px] text-text-muted';
const SQUARE_BUTTON = 'w-fit';

function turnStatusNode(tone: StatusTone | null, text: string | null) {
  return tone && text ? <StatusDot tone={tone}>{text}</StatusDot> : null;
}

function turnClock(timestamp: string, m: MessageRenderer): string {
  return compactInstant(timestamp, m, { olderWithClock: true })?.text ?? timestamp;
}

function imageFiles(attachments: BubbleAttachment[]): FileAttachment[] {
  return attachments.filter((item): item is FileAttachment => item.kind === 'image');
}

function StandaloneAgentMessageRow({ message, sessionId }: { message: StandaloneAgentMessage; sessionId: string }) {
  const m = useMessage();
  const delivery = deliveryStatusLabel(message.row.delivery_status);
  return (
    <li
      className="flex min-w-0 flex-col items-start gap-[6px]"
      data-standalone-outbound-id={message.row.id}
      data-ledger-key={`outbound:${message.row.id}`}
      data-message-role="agent"
    >
      <div className={META_LINE}>
        <span>{PRODUCT_NAME}</span>
        <time className="tabular-nums">{turnClock(message.row.timestamp, m)}</time>
        {delivery ? (
          <StatusDot tone={deliveryIssue(message.row.delivery_status ?? null)?.tone ?? 'idle'}>
            {typeof delivery === 'string' ? delivery : m(delivery)}
          </StatusDot>
        ) : null}
      </div>
      {message.text !== null ? (
        <div className={agentBubbleClass(message.text)}>
          <BubbleText text={message.text} files={imageFiles(message.attachments)} sessionId={sessionId} />
        </div>
      ) : null}
      <AttachmentBlocks
        attachments={message.attachments}
        sessionId={sessionId}
        timeOf={(timestamp) => turnClock(timestamp, m)}
      />
      <TurnSummaryRow
        detail={turnDetailOf({ traceData: null, internalRows: [], usage: null, m })}
        number={null}
        processing={false}
        currentTool={null}
        turnStart={null}
        segment={null}
        onSegment={() => undefined}
      />
    </li>
  );
}

export interface TurnHistoryState {
  totalTurns: number | null;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  error: Error | null;
  onLoadEarlier: () => void;
}

function scrollParent(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

function TurnHistoryLine({
  history,
  first,
  last,
  ledgerRef,
  firstKey,
}: {
  history: TurnHistoryState;
  first: number | null;
  last: number | null;
  ledgerRef: RefObject<HTMLElement | null>;
  firstKey: string | null;
}) {
  const m = useMessage();
  const anchor = useRef<{ key: string; top: number } | null>(null);
  const { hasEarlier, loadingEarlier, error, onLoadEarlier } = history;

  const loadEarlier = useCallback(() => {
    const ledger = ledgerRef.current;
    if (ledger) {
      const scroller = scrollParent(ledger);
      const viewTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const entries = [...ledger.querySelectorAll<HTMLElement>('[data-ledger-key]')];
      const visible = entries.find((entry) => entry.getBoundingClientRect().bottom > viewTop) ?? entries[0];
      anchor.current = visible ? { key: visible.dataset.ledgerKey!, top: visible.getBoundingClientRect().top } : null;
    }
    onLoadEarlier();
  }, [ledgerRef, onLoadEarlier]);

  useLayoutEffect(() => {
    const saved = anchor.current;
    const ledger = ledgerRef.current;
    if (!saved || !ledger || loadingEarlier) return;
    anchor.current = null;
    const element = ledger.querySelector<HTMLElement>(`[data-ledger-key="${CSS.escape(saved.key)}"]`);
    if (!element) return;
    const shift = element.getBoundingClientRect().top - saved.top;
    if (shift === 0) return;
    const scroller = scrollParent(ledger);
    if (scroller) scroller.scrollTop += shift;
    else window.scrollBy(0, shift);
  }, [firstKey, ledgerRef, loadingEarlier]);

  const text = error
    ? m({ key: 'sessionTurns.history.failed', params: {} })
    : loadingEarlier
      ? m({ key: 'sessionTurns.history.loading', params: {} })
      : history.totalTurns !== null && !hasEarlier
        ? m({ key: 'sessionTurns.history.complete', params: { total: history.totalTurns } })
        : history.totalTurns !== null && first !== null && last !== null
          ? m({ key: 'sessionTurns.history.partial', params: { total: history.totalTurns, first, last } })
          : null;
  if (text === null && !hasEarlier) return null;
  const offersEarlier = hasEarlier && !loadingEarlier && !error;
  return (
    <div className="flex min-w-0 items-center gap-[12px]" data-turn-history>
      <span className="h-px min-w-[24px] flex-1 bg-border" aria-hidden />
      <button
        type="button"
        onClick={loadEarlier}
        disabled={!hasEarlier || loadingEarlier}
        aria-busy={loadingEarlier}
        data-load-earlier-turns
        className={`group flex min-w-0 flex-wrap items-center justify-center gap-x-[16px] gap-y-[4px] text-center text-[12px] leading-[16px] disabled:cursor-default ${
          error ? 'text-danger-text' : 'text-text-muted'
        }`}
      >
        {text !== null ? (
          <span className="flex min-w-0 items-center gap-[8px]">
            {loadingEarlier ? <LoaderCircle size={12} className="shrink-0 animate-spin" aria-hidden /> : null}
            <span className="min-w-0 break-words">{text}</span>
          </span>
        ) : null}
        {offersEarlier ? (
          <span className="shrink-0 font-medium text-text-secondary group-hover:text-text" data-load-earlier-label>
            {m({ key: 'sessionTurns.history.earlier', params: {} })}
          </span>
        ) : null}
      </button>
      <span className="h-px min-w-[24px] flex-1 bg-border" aria-hidden />
    </div>
  );
}

function recordSnapshot(number: number, items: TranscriptItemView[]): TurnRecordSnapshot {
  return { number, conditions: runConditions(items) };
}

function itemTime(value: string | null | undefined): number | null {
  const parsed = value ? parseRuntimeTimestamp(value)?.getTime() : undefined;
  return parsed === undefined || Number.isNaN(parsed) ? null : parsed;
}

function turnRange(turn: ConversationTurn): { from: number; to: number } {
  const from = timestampValue(turn.inbound.timestamp);
  const times = [
    ...turn.traceItems.map((item) => itemTime(item.timestamp)),
    ...hostToolItems(turn.inbound).map((item) => itemTime(item.timestamp)),
    ...turn.internalRows.map((row) => itemTime(row.timestamp)),
    ...(turn.finalReply ? [itemTime(turn.finalReply.row.timestamp)] : []),
  ].filter((value): value is number => value !== null);
  return { from, to: Math.max(from, ...times) };
}

export function ConversationView({
  sessionId,
  inbound,
  outbound,
  processing,
  transcript = null,
  transcriptLoading = false,
  transcriptError = null,
  usage = null,
  conversationError = null,
  conversationOutboundTruncated = false,
  currentTool = null,
  onReloadTranscript,
  turnMeta = null,
  unboundTrace: hostUnbound = [],
  history = null,
  focusMessageId = null,
  events = [],
  showEvents = true,
  onlyTurnId = null,
  runLabel = null,
}: {
  sessionId: string;
  inbound: DrawerInboundMsg[];
  outbound: DrawerOutboundMsg[];
  processing: DrawerProcessingRow[];
  transcript?: SessionTranscriptData | null;
  transcriptLoading?: boolean;
  transcriptError?: Error | null;
  usage?: SessionUsageData | null;
  conversationError?: Error | null;
  conversationOutboundTruncated?: boolean;
  currentTool?: { tool: string; startedAt: string; declaredTimeoutMs: number | null } | null;
  onReloadTranscript?: () => void;
  turnMeta?: ReadonlyMap<string, TurnMetaView> | null;
  unboundTrace?: TranscriptItemView[];
  history?: TurnHistoryState | null;
  focusMessageId?: string | null;
  events?: EventView[];
  showEvents?: boolean;
  onlyTurnId?: string | null;
  runLabel?: string | null;
}) {
  const m = useMessage();
  const ledgerRef = useRef<HTMLElement | null>(null);
  const [segment, setSegment] = useState<{ turn: string; key: string } | null>(null);
  const drawerTurns: Array<{ id: string; number: number | null; range: string | null; detail: TurnDetail }> = [];
  const statusByInbound = new Map(processing.map((row) => [row.message_id, row.status]));
  const { turns, standaloneMessages, unboundOutbound, unboundTrace } = buildTurns(
    inbound,
    outbound,
    transcript,
    m,
    turnMeta,
    hostUnbound,
    Boolean(history?.hasEarlier),
  );
  const hasEarlier = turnMeta ? false : Boolean(transcript?.nextCursor);
  const unboundSteps = buildSteps(unboundTrace, unboundOutbound, m);
  const mergedCount = new Map<string, number>();
  for (const meta of turnMeta?.values() ?? []) {
    if (meta.mergedInto) mergedCount.set(meta.mergedInto, (mergedCount.get(meta.mergedInto) ?? 0) + 1);
  }
  const previousByTurn = new Map<string, PreviousTurn>();
  let previousSnapshot: TurnRecordSnapshot | null = null;
  for (const turn of turns) {
    const meta = turnMeta?.get(turn.inbound.id);
    if (meta?.mergedInto) continue;
    const number = meta?.number ?? null;
    previousByTurn.set(turn.inbound.id, previousSnapshot ? { kind: 'turn', turn: previousSnapshot } : null);
    if (number !== null) previousSnapshot = recordSnapshot(number, turn.traceItems);
  }
  const numbers = turns.flatMap((turn) => {
    const number = turnMeta?.get(turn.inbound.id)?.number;
    return typeof number === 'number' ? [number] : [];
  });
  const ranges = new Map(turns.map((turn) => [turn.inbound.id, turnRange(turn)]));
  const firstTurnAt = Math.min(...[...ranges.values()].map((range) => range.from));
  const eventTime = (event: EventView) => timestampValue(event.occurredAt);
  const eventsIn = (turn: ConversationTurn): EventView[] => {
    const range = ranges.get(turn.inbound.id)!;
    return showEvents ? events.filter((event) => eventTime(event) >= range.from && eventTime(event) <= range.to) : [];
  };
  const looseEvents = showEvents
    ? events.filter(
        (event) =>
          !turns.some((turn) => {
            const range = ranges.get(turn.inbound.id)!;
            return eventTime(event) >= range.from && eventTime(event) <= range.to;
          }) &&
          (eventTime(event) >= firstTurnAt || (!history?.hasEarlier && turns.length === 0)),
      )
    : [];
  const shownTurns = onlyTurnId ? turns.filter((turn) => turn.inbound.id === onlyTurnId) : turns;
  const sortedItems = [
    ...shownTurns.map((turn) => ({ kind: 'turn' as const, timestamp: turn.inbound.timestamp, turn })),
    ...(onlyTurnId ? [] : standaloneMessages).map((message) => ({
      kind: 'standalone' as const,
      timestamp: message.row.timestamp,
      message,
    })),
    ...(onlyTurnId ? [] : looseEvents).map((event) => ({ kind: 'event' as const, timestamp: event.occurredAt, event })),
  ].sort((a, b) => timestampValue(a.timestamp) - timestampValue(b.timestamp));
  const ledgerItems: Array<
    | ((typeof sortedItems)[number] & { kind: 'turn' | 'standalone' })
    | { kind: 'events'; timestamp: string; events: EventView[] }
  > = [];
  for (const entry of sortedItems) {
    if (entry.kind !== 'event') {
      ledgerItems.push(entry);
      continue;
    }
    const last = ledgerItems.at(-1);
    if (last?.kind === 'events') last.events.push(entry.event);
    else ledgerItems.push({ kind: 'events', timestamp: entry.timestamp, events: [entry.event] });
  }
  const turnPosition = new Map(turns.map((turn, index) => [turn.inbound.id, index]));

  const keyed = ledgerItems.flatMap((entry) =>
    entry.kind === 'turn'
      ? [`turn:${entry.turn.inbound.id}`]
      : entry.kind === 'standalone'
        ? [`outbound:${entry.message.row.id}`]
        : [],
  );
  const firstKey = keyed[0] ?? null;
  const lastKey = keyed.at(-1) ?? null;
  const openedAtNewest = useRef(false);
  useLayoutEffect(() => {
    if (openedAtNewest.current || !history || !lastKey || focusMessageId) return;
    openedAtNewest.current = true;
    ledgerRef.current
      ?.querySelector<HTMLElement>(`[data-ledger-key="${CSS.escape(lastKey)}"]`)
      ?.scrollIntoView?.({ block: 'end' });
  }, [focusMessageId, history, lastKey]);

  if (keyed.length === 0 && (onlyTurnId || (unboundOutbound.length === 0 && !history?.hasEarlier))) {
    return (
      <p className="rounded-md border border-border bg-surface px-[16px] py-[20px] text-row text-text-muted">
        {m({ key: 'sessions.reader.emptyConversation', params: {} })}
      </p>
    );
  }

  const ledger = (
    <section
      ref={ledgerRef}
      data-conversation-ledger
      className="flex min-w-0 shrink-0 flex-col gap-[28px] overflow-hidden pb-[8px]"
    >
      {history && !onlyTurnId ? (
        <TurnHistoryLine
          history={history}
          first={numbers.length > 0 ? Math.min(...numbers) : null}
          last={numbers.length > 0 ? Math.max(...numbers) : null}
          ledgerRef={ledgerRef}
          firstKey={firstKey}
        />
      ) : !transcript && !transcriptLoading && onReloadTranscript ? (
        <Button size="sm" onClick={onReloadTranscript} className="self-center">
          {m({ key: 'sessions.reader.loadTrace', params: {} })}
        </Button>
      ) : null}

      {conversationError ? (
        <Notice tone="error" title={m({ key: 'sessions.reader.conversationReadFailed', params: {} })}>
          {m(sessionFailure(conversationError, productFailure('session_conversation_read_failed', {})).message)}
        </Notice>
      ) : null}

      {conversationOutboundTruncated ? (
        <Notice tone="warn">{m({ key: 'sessions.reader.outboundTruncated', params: {} })}</Notice>
      ) : null}

      <ol
        className="flex flex-col gap-[28px]"
        aria-label={m({ key: 'sessions.reader.conversationMessages', params: {} })}
      >
        {ledgerItems.map((entry) => {
          if (entry.kind === 'events') {
            return (
              <li key={`events:${entry.events[0].id}`} className="min-w-0" data-ledger-events>
                <ul className="flex flex-col gap-[6px]">
                  {entry.events.map((event) => (
                    <EventLine key={event.id} event={event} />
                  ))}
                </ul>
              </li>
            );
          }
          if (entry.kind === 'standalone') {
            return (
              <StandaloneAgentMessageRow
                key={`outbound:${entry.message.row.id}`}
                message={entry.message}
                sessionId={sessionId}
              />
            );
          }
          const turn = entry.turn;
          const meta = turnMeta?.get(turn.inbound.id) ?? null;
          const merged = mergedCount.get(turn.inbound.id) ?? 0;
          const index = turnPosition.get(turn.inbound.id) ?? -1;
          const status = statusByInbound.get(turn.inbound.id);
          const taskChip = turn.task && status !== 'processing' ? taskOutcomeChip(turn.task.outcome) : null;
          const statusText = taskChip
            ? m(taskChip.label)
            : status && status !== 'completed'
              ? STATUS_LABELS[status]
                ? m(STATUS_LABELS[status])
                : status
              : null;
          const statusTone: StatusTone | null = taskChip
            ? taskChip.tone
            : status === 'failed' || status === 'crashed'
              ? 'danger'
              : status === 'processing'
                ? 'info'
                : status
                  ? 'idle'
                  : null;
          const turnUsage = meta
            ? summaryUsageFromTurn(meta)
            : summaryUsageFromLedger(usageForTurn(turn.inbound, usage));
          const turnRecords: TurnRecordsInput | null = meta
            ? {
                conditions: runConditions(turn.traceItems),
                rules: ruleSections(turn.traceItems),
                usage: turnUsage?.split ?? null,
                previous: previousByTurn.get(turn.inbound.id) ?? null,
                items: turn.traceItems,
              }
            : null;
          const records = turnRecords && hasTurnRecords(turnRecords) ? turnRecords : null;
          const replyDelivery = deliveryStatusLabel(turn.finalReply?.row.delivery_status);
          const handedOver = Boolean(meta?.mergedInto) && !turn.finalReply && turn.traceItems.length === 0;
          const turnMetaFacts = (
            <>
              {meta && handedOver ? (
                <span>{m({ key: 'sessionTurns.turn.number', params: { n: meta.number } })}</span>
              ) : null}
              {merged > 0 ? <span>{m({ key: 'sessionTurns.turn.batched', params: { n: merged + 1 } })}</span> : null}
              {meta?.mergedInto ? <span>{m({ key: 'sessionTurns.turn.mergedInto', params: {} })}</span> : null}
            </>
          );
          const providerHasCalls = turn.traceItems.some(
            (item) => item.kind === 'tool_call' || item.semantic?.type === 'mcp_tool_completed',
          );
          const useHostTools = !providerHasCalls;
          const hostItems = useHostTools ? hostToolItems(turn.inbound) : [];
          const hostInputOnly = hostItems.length > 0 && hostItems.every((item) => item.tool?.output === null);
          const providerItems =
            hostItems.length > 0
              ? turn.traceItems.filter(
                  (item) => item.kind !== 'tool_call' && item.semantic?.type !== 'mcp_tool_completed',
                )
              : turn.traceItems;
          const unavailable = meta?.trace.unavailable ?? null;
          const traceData =
            transcript || hostItems.length > 0 || (meta && providerItems.length > 0)
              ? transcriptSlice(
                  transcript ?? {
                    session: null,
                    items: [],
                    skipped: { encryptedReasoning: 0 },
                    files: [],
                    hasMore: false,
                    nextCursor: null,
                    readErrors: [],
                  },
                  [...providerItems, ...hostItems],
                )
              : null;
          const traceNotices = (
            <>
              {meta &&
              (meta.trace.omittedItems > 0 || meta.trace.partial || turn.traceItems.some((item) => item.truncated)) ? (
                <Notice tone="info" data-turn-trace-note="">
                  {[
                    meta.trace.omittedItems > 0
                      ? m({ key: 'sessionTurns.trace.omitted', params: { n: meta.trace.omittedItems } })
                      : null,
                    meta.trace.partial ? m({ key: 'sessionTurns.trace.partial', params: {} }) : null,
                    turn.traceItems.some((item) => item.truncated)
                      ? m({ key: 'sessionTurns.trace.shortened', params: {} })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(m({ key: 'sessionTurns.usage.clauseSeparator', params: {} }))}
                </Notice>
              ) : null}
              {hostItems.length > 0 && (hostInputOnly || unavailable) ? (
                <Notice tone="info" data-turn-trace-source="">
                  {[
                    unavailable ? m({ key: UNAVAILABLE_KEYS[unavailable], params: {} }) : null,
                    hostInputOnly ? m({ key: 'sessionTurns.trace.chronicleInputOnly', params: {} }) : null,
                  ]
                    .filter(Boolean)
                    .join(m({ key: 'sessionTurns.usage.clauseSeparator', params: {} }))}
                </Notice>
              ) : null}
              {useHostTools && turn.inbound.turnEvidence?.toolsTruncated ? (
                <Notice tone="warn">{m({ key: 'sessionReading.toolsTruncated', params: {} })}</Notice>
              ) : null}
              {!useHostTools && hasEarlier ? (
                <Notice tone="info">{m({ key: 'sessionReading.loadedToolsOnly', params: {} })}</Notice>
              ) : null}
            </>
          );
          const noteShown =
            Boolean(
              meta &&
              (meta.trace.omittedItems > 0 || meta.trace.partial || turn.traceItems.some((item) => item.truncated)),
            ) ||
            (hostItems.length > 0 && (hostInputOnly || Boolean(unavailable))) ||
            Boolean(useHostTools && turn.inbound.turnEvidence?.toolsTruncated) ||
            (!useHostTools && hasEarlier);
          const traceShown = traceData || transcriptLoading || transcriptError || meta !== null;
          const detail = turnDetailOf({
            traceData,
            internalRows: turn.internalRows,
            usage: turnUsage,
            m,
            evidenceModel: turn.inbound.turnEvidence?.modelId ?? null,
            evidenceLatencyMs: turn.inbound.turnEvidence?.latencyMs ?? null,
            toolCount: useHostTools ? turn.inbound.turnEvidence?.toolCount : undefined,
            toolsTruncated: useHostTools && Boolean(turn.inbound.turnEvidence?.toolsTruncated),
            records,
            traceLoaded: meta !== null,
            events: eventsIn(turn),
            replyText: turn.finalReply?.text ?? turn.panelOnlyReply,
            turnStart: turn.inbound.timestamp,
            trigger: turn.task ? 'schedule' : 'message',
            pending:
              traceShown || noteShown ? (
                <div className="flex min-w-0 flex-col gap-[8px]">
                  {traceShown && !(traceData && traceData.items.length > 0) ? (
                    <TracePending
                      loading={transcriptLoading}
                      error={transcriptError}
                      loaded={meta !== null}
                      unavailable={unavailable}
                    />
                  ) : null}
                  {traceNotices}
                </div>
              ) : null,
          });
          const opensDrawer = !handedOver && detail.hasDetail;
          if (opensDrawer)
            drawerTurns.push({
              id: turn.inbound.id,
              number: meta?.number ?? null,
              range: turnRangeText(
                turn.inbound.timestamp,
                detail.trace?.end ?? ranges.get(turn.inbound.id)?.to ?? null,
                m,
              ),
              detail,
            });
          return (
            <li
              key={turn.inbound.id}
              id={focusMessageId === turn.inbound.id ? `message-${turn.inbound.id}` : undefined}
              className={`flex min-w-0 flex-col gap-[10px]${focusMessageId === turn.inbound.id ? ' rounded-md outline outline-1 outline-accent' : ''}`}
              data-turn-id={turn.inbound.id}
              data-ledger-key={`turn:${turn.inbound.id}`}
              data-turn-number={meta?.number}
            >
              {turn.task && runLabel ? (
                <RunPrompt label={runLabel} timestamp={turn.inbound.timestamp} prompt={turn.task.prompt} />
              ) : turn.task ? (
                <TaskTriggerCard
                  task={turn.task}
                  timestamp={turn.inbound.timestamp}
                  meta={turnMetaFacts}
                  noDelivery={turn.panelOnlyReply !== null}
                />
              ) : (
                <div className="flex min-w-0 flex-col items-end gap-[4px]" data-message-role="user">
                  <div className={META_LINE}>
                    <span>{turn.sender ?? m({ key: 'sessions.reader.user', params: {} })}</span>
                    <time className="tabular-nums">{turnClock(turn.inbound.timestamp, m)}</time>
                    {turnMetaFacts}
                  </div>
                  <AttachmentBlocks
                    attachments={turn.inboundFiles}
                    sessionId={sessionId}
                    timeOf={(timestamp) => turnClock(timestamp, m)}
                    align="end"
                  />
                  {turn.text.trim() ? (
                    <div className={USER_BUBBLE}>
                      <BubbleText text={turn.text} sessionId={sessionId} />
                    </div>
                  ) : null}
                </div>
              )}

              {handedOver ? null : (
                <TurnAnswer turnId={turn.inbound.id}>
                  <div className={META_LINE}>
                    <span>{PRODUCT_NAME}</span>
                    {turn.finalReply ? (
                      <time className="tabular-nums">{turnClock(turn.finalReply.row.timestamp, m)}</time>
                    ) : null}
                    {turnStatusNode(statusTone, statusText)}
                    {replyDelivery ? (
                      <StatusDot tone={deliveryIssue(turn.finalReply?.row.delivery_status ?? null)?.tone ?? 'idle'}>
                        {typeof replyDelivery === 'string' ? replyDelivery : m(replyDelivery)}
                      </StatusDot>
                    ) : null}
                  </div>
                  {turn.finalReply ? (
                    <div className={agentBubbleClass(turn.finalReply.text)}>
                      <BubbleText
                        text={turn.finalReply.text}
                        files={imageFiles(turn.attachments)}
                        sessionId={sessionId}
                      />
                    </div>
                  ) : turn.panelOnlyReply ? (
                    <div className={agentBubbleClass(turn.panelOnlyReply)}>
                      <BubbleText text={turn.panelOnlyReply} sessionId={sessionId} />
                    </div>
                  ) : status === 'processing' ? null : (
                    <p className="text-row max-w-[min(100%,640px)] rounded-md border border-border px-[14px] py-[9px] text-text-muted">
                      {m({ key: 'sessions.reader.noFinalReply', params: {} })}
                    </p>
                  )}
                  <AttachmentBlocks
                    attachments={turn.attachments}
                    sessionId={sessionId}
                    timeOf={(timestamp) => turnClock(timestamp, m)}
                  />

                  <TurnSummaryRow
                    detail={detail}
                    number={meta?.number ?? null}
                    processing={status === 'processing'}
                    currentTool={status === 'processing' ? currentTool : null}
                    turnStart={turn.inbound.timestamp}
                    extraFacts={turn.task ? taskOutcomeFacts(turn.task.outcome, m) : []}
                    segment={segment?.turn === turn.inbound.id ? segment.key : null}
                    onSegment={(key) => setSegment(key === null ? null : { turn: turn.inbound.id, key })}
                    drawerId={opensDrawer ? turn.inbound.id : undefined}
                  />
                  {turn.traceItems.length === 0 &&
                  !turnMeta &&
                  !hasEarlier &&
                  !transcriptLoading &&
                  index === 0 &&
                  onReloadTranscript ? (
                    <Button size="sm" onClick={onReloadTranscript} className={SQUARE_BUTTON}>
                      {m({
                        key: transcriptError ? 'sessions.reader.reloadTrace' : 'sessions.reader.refreshTrace',
                        params: {},
                      })}
                    </Button>
                  ) : null}
                </TurnAnswer>
              )}
            </li>
          );
        })}
      </ol>

      <TurnDrawerFor turns={drawerTurns} />

      {unboundSteps.length > 0 && !onlyTurnId ? (
        <section className="flex min-w-0 flex-col gap-[8px]" data-unbound-records>
          <h4 className="text-[13px] font-semibold leading-[18px] text-text-secondary">
            {m({ key: 'sessions.reader.unboundRecords', params: { n: unboundSteps.length } })}
          </h4>
          <StepList steps={unboundSteps} />
        </section>
      ) : null}
    </section>
  );
  return <TurnDrawerScope>{ledger}</TurnDrawerScope>;
}
