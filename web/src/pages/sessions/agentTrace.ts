import { transcriptCallIdentity, type TranscriptItemView } from '../../hooks/useSessionDetail';
import { parseRuntimeTimestamp } from '../../lib/format';
import { toolCallStatus } from './TranscriptView';
import { flattenTextBlocks, stdinWaitDuration, toolView } from './toolCallView';

export interface Span {
  from: number;
  to: number;
}

export interface TraceCall {
  key: string;
  at: number;
  tool: string;
  op: string | null;
  label: string;
  argsText: string;
  command: string | null;
  failed: boolean;
  status: 'success' | 'failure' | 'unknown';
  noResult: boolean;
  error: string | null;
  resultText: string | null;
  durationMs: number | null;
  otherRun: number | null;
}

export interface TraceStep {
  kind: 'step';
  key: string;
  think: Span | null;
  tool: Span | null;
  thinkMs: number | null;
  toolMs: number | null;
  failed: boolean;
  calls: TraceCall[];
  nested: boolean;
  label: string;
  script: string | null;
  otherRun: number | null;
  scriptFailed: boolean;
  at: number;
}

export type GapReason = 'queue' | 'container' | 'beforeSchedule' | 'beforeMessage' | 'unrecorded';

export interface TraceGap {
  kind: 'gap';
  key: string;
  span: Span;
  reason: GapReason;
  withEvents?: boolean;
}

export interface TraceEvent {
  kind: 'event';
  key: string;
  at: number;
  eventKind: string;
  summary: string | null;
}

export interface TraceFinal {
  kind: 'final';
  key: string;
  think: Span;
}

export interface TracePhase {
  kind: 'phase';
  key: string;
  name: string;
  span: Span;
}

export type TraceRow = TraceStep | TraceGap | TraceFinal | TracePhase | TraceEvent;

export interface TraceSummary {
  totalMs: number;
  queueMs: number | null;
  containerMs: number | null;
  unrecordedStartMs: number | null;
  steps: number;
  calls: number;
  unknown: number;
  failures: number;
  retries: number;
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
}

export interface AgentTrace {
  start: number;
  end: number;
  rows: TraceRow[];
  compressed: Span[];
  summary: TraceSummary;
  trigger?: 'schedule' | 'message' | 'run';
}

export interface TraceInput {
  items: TranscriptItemView[];
  start: number | null;
  end?: number | null;
  trigger: 'schedule' | 'message' | 'run';
  events?: Array<{ at: number; kind: string; summary?: string | null; id?: string }>;
  runId?: number | null;
  phases?: Array<{ name: string; from: number; to: number }>;
  usageAt?: number | null;
}

export const COMPRESS_SHARE = 0.05;
export const COMPRESSED_PX = 28;
export const MIN_BAR_PX = 2;
const SECOND = 1000;

export function timeOf(value: string | null | undefined): number | null {
  const date = parseRuntimeTimestamp(value ?? null);
  return date ? date.getTime() : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function argumentsOf(item: TranscriptItemView): unknown {
  const tool = item.tool!;
  if (tool.argumentsValue !== undefined) return tool.argumentsValue;
  try {
    return JSON.parse(tool.arguments) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return tool.arguments;
  }
}

export function baseToolName(name: string): string {
  const parts = name.split('__');
  return parts[parts.length - 1] || name;
}

const COMMAND_TOOLS = new Set(['command', 'shell', 'exec_command', 'local_shell', 'Bash', 'bash']);
const ARG_KEYS = ['file_path', 'path', 'pattern', 'query', 'url', 'command', 'cmd', 'description', 'prompt', 'name'];

export function shortenPaths(text: string): string {
  return text.replace(/(?:~|\.{0,2})?\/[^\s'"]*\/([^\s/'"]+)/g, '$1');
}

function clip(text: string, max = 60): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max).trimEnd() : line;
}

export function commandText(args: unknown): string | null {
  const value = record(args);
  const raw = value ? (value.command ?? value.cmd ?? value.argv) : args;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every((part) => typeof part === 'string')) {
    const parts = raw as string[];
    const flag = parts.findIndex((part) => part === '-lc' || part === '-c');
    if (flag >= 0 && flag + 1 < parts.length) return parts.slice(flag + 1).join(' ');
    return parts.join(' ');
  }
  return null;
}

function opOf(args: unknown): string | null {
  let value = record(args);
  if (!value && typeof args === 'string') {
    try {
      value = record(JSON.parse(args));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      value = null;
    }
  }
  return value && typeof value.op === 'string' && value.op ? value.op : null;
}

export function callLabel(name: string, args: unknown): { tool: string; op: string | null; label: string } {
  const tool = baseToolName(name);
  const op = opOf(args);
  if (op && /^chronicle_/.test(tool)) return { tool, op, label: op };
  if (COMMAND_TOOLS.has(tool)) {
    const command = commandText(args);
    if (command) return { tool, op, label: clip(shortenPaths(command)) };
  }
  const value = record(args);
  let detail: string | null = null;
  if (value) {
    for (const key of ARG_KEYS) {
      if (typeof value[key] === 'string' && value[key]) {
        detail = value[key] as string;
        break;
      }
    }
    detail ??= (Object.values(value).find((entry) => typeof entry === 'string' && entry) as string | undefined) ?? null;
  } else if (typeof args === 'string' && args.trim() && args.trim() !== '{}') {
    detail = args;
  }
  return { tool, op, label: detail ? clip(`${tool} ${clip(shortenPaths(detail), 40)}`) : tool };
}

export function runIdInText(text: string): number | null {
  const ids = new Set([...text.matchAll(/"run_id"\s*:\s*(\d+)/g)].map((match) => Number(match[1])));
  if (ids.size !== 1) return null;
  const [id] = ids;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function runIdOf(args: unknown, depth = 0): number | null {
  if (depth > 4) return null;
  if (typeof args === 'string') {
    try {
      return runIdOf(JSON.parse(args), depth + 1);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return runIdInText(args);
    }
  }
  if (Array.isArray(args)) {
    const flag = args.indexOf('--run-id');
    if (flag >= 0) {
      const id = Number(args[flag + 1]);
      if (Number.isSafeInteger(id) && id > 0) return id;
    }
    for (const entry of args) {
      if (entry && typeof entry === 'object') {
        const found = runIdOf(entry, depth + 1);
        if (found !== null) return found;
      }
    }
    return null;
  }
  const value = record(args);
  if (!value) return null;
  for (const key of ['run_id', 'runId']) {
    const id = Number(value[key]);
    if (value[key] !== undefined && value[key] !== null && Number.isSafeInteger(id) && id > 0) return id;
  }
  for (const entry of Object.values(value)) {
    const nested =
      entry && typeof entry === 'object' ? entry : typeof entry === 'string' && /^\s*[[{]/.test(entry) ? entry : null;
    if (nested !== null) {
      const found = runIdOf(nested, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

export function runWindowEnd(finished: number): number {
  return finished % SECOND === 0 ? finished + SECOND - 1 : finished;
}

function outputText(item: TranscriptItemView): string {
  const tool = item.tool!;
  return flattenTextBlocks(tool.outputValue) ?? tool.output ?? '';
}

export function wallTimeMs(item: TranscriptItemView): number | null {
  const tool = item.tool!;
  const value = record(tool.outputValue);
  if (value && typeof value.wall_time_seconds === 'number') return value.wall_time_seconds * SECOND;
  const match = /Wall time:?\s*([\d.]+)\s*s(?:econds?)?\b/i.exec(`${tool.output ?? ''}\n${outputText(item)}`);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? seconds * SECOND : null;
}

export function errorText(item: TranscriptItemView): string | null {
  const text = outputText(item).trim();
  if (!text) return null;
  const line = text.split('\n').find((candidate) => /^\s*error\b/i.test(candidate));
  return clip(line ?? text, 400);
}

function resultTextOf(item: TranscriptItemView): string | null {
  const tool = item.tool!;
  if (tool.output === null && (tool.outputValue === null || tool.outputValue === undefined)) return null;
  const view = toolView({
    name: tool.name,
    arguments: tool.argumentsValue ?? tool.arguments,
    result: tool.outputValue ?? tool.output,
    status: 'unknown',
    durationMs: null,
  });
  const text = view.kind === 'command' ? view.output : (flattenTextBlocks(tool.outputValue) ?? tool.output ?? '');
  return text.trim() ? text : null;
}

function argsTextOf(item: TranscriptItemView, args: unknown): string {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return item.tool!.arguments;
  }
}

function durationOf(item: TranscriptItemView): number | null {
  const tool = item.tool!;
  if (tool.durationMs !== null && tool.durationMs !== undefined) return tool.durationMs;
  const result = tool.outputValue ?? tool.output;
  const view = toolView({
    name: tool.name,
    arguments: tool.argumentsValue ?? tool.arguments,
    result,
    status: 'unknown',
    durationMs: null,
  });
  return view.kind === 'command' ? view.durationMs : stdinWaitDuration(tool.name, result);
}

type CallStatus = TraceCall['status'];
type CompletedCalls = ReadonlyMap<string, CallStatus>;

function completedCalls(items: readonly TranscriptItemView[]): CompletedCalls {
  const completed = new Map<string, CallStatus>();
  for (const [index, item] of items.entries()) {
    if (item.semantic?.type !== 'mcp_tool_completed') continue;
    const key = transcriptCallIdentity(item, `completed-${index}`);
    completed.set(key, mergedCallStatus(completed.get(key) ?? 'unknown', item.semantic.status));
  }
  return completed;
}

function mergedCallStatus(own: CallStatus, reported: CallStatus | undefined): CallStatus {
  if (reported === undefined) return own;
  return reported === 'failure' || own === 'unknown' ? reported : own;
}

function toCall(
  item: TranscriptItemView,
  at: number,
  index: number,
  runId: number | null,
  completed: CompletedCalls,
): TraceCall {
  const args = argumentsOf(item);
  const { tool, op, label } = callLabel(item.tool!.name, args);
  const status = mergedCallStatus(
    toolCallStatus(item.tool!),
    completed.get(transcriptCallIdentity(item, `call-${index}`)),
  );
  const named = runIdOf(args);
  return {
    key: item.tool!.callId ?? item.id ?? `call-${index}`,
    at,
    tool,
    op,
    label,
    argsText: argsTextOf(item, args),
    command: COMMAND_TOOLS.has(tool) ? commandText(args) : null,
    failed: status === 'failure',
    status,
    noResult: item.tool!.output === null && status === 'unknown',
    error: status === 'failure' ? errorText(item) : null,
    resultText: resultTextOf(item),
    durationMs: durationOf(item),
    otherRun: runId !== null && named !== null && named !== runId ? named : null,
  };
}

export function scriptLabel(source: string): string | null {
  const op = /\bop\s*:\s*["'`]([\w-]+)["'`]/.exec(source);
  if (op) return op[1];
  const tool = /\btools\.([A-Za-z_$][\w$]*)\s*\(/.exec(source);
  return tool ? baseToolName(tool[1]) : null;
}

export function scriptRunIds(source: string): number[] {
  const ids = [...source.matchAll(/(?:run_?id["']?\s*[:=]\s*["']?|--run-id["']?\s*,?\s*["']?)(\d+)/gi)].map((match) =>
    Number(match[1]),
  );
  return [...new Set(ids)];
}

function scriptSource(args: unknown): string | null {
  if (typeof args === 'string') return args;
  const value = record(args);
  for (const key of ['code', 'script', 'source', 'input'])
    if (typeof value?.[key] === 'string') return value[key] as string;
  return null;
}

interface Timed {
  item: TranscriptItemView;
  at: number;
  index: number;
}

const isExec = (item: TranscriptItemView) => item.kind === 'tool_call' && item.tool?.name === 'exec';
const semanticType = (item: TranscriptItemView) => item.semantic?.type;

function stepOf(
  key: string,
  calls: TraceCall[],
  think: Span | null,
  tool: Span | null,
  toolMs: number | null,
  extra: { nested: boolean; label?: string | null; script?: string | null; failed?: boolean; ownScript?: boolean },
): TraceStep {
  const own = calls.filter((call) => call.otherRun === null);
  const foreign = calls.length > 0 && own.length === 0 && !extra.ownScript ? calls[0].otherRun : null;
  const childFailed = (foreign === null ? own : calls).some((call) => call.failed);
  const scriptFailed = Boolean(extra.failed) && !calls.some((call) => call.failed);
  return {
    kind: 'step',
    key,
    think,
    tool,
    thinkMs: think ? think.to - think.from : null,
    toolMs,
    failed: scriptFailed || childFailed,
    calls,
    nested: extra.nested,
    label: (own[0] ?? calls[0])?.label ?? extra.label ?? '',
    script: extra.script ?? null,
    otherRun: foreign,
    scriptFailed,
    at: think?.from ?? tool?.from ?? calls[0]?.at ?? 0,
  };
}

function codexSteps(
  timed: Timed[],
  runId: number | null,
  completed: CompletedCalls,
): { steps: TraceStep[]; end: number } {
  const groups: Array<{ exec: Timed | null; children: Timed[] }> = [];
  for (const entry of timed) {
    if (entry.item.kind !== 'tool_call' || !entry.item.tool) continue;
    if (isExec(entry.item)) groups.push({ exec: entry, children: [] });
    else if (groups.length > 0 && groups[groups.length - 1].exec) groups[groups.length - 1].children.push(entry);
    else groups.push({ exec: null, children: [entry] });
  }
  let previous = timed[0]?.at ?? 0;
  const steps: TraceStep[] = [];
  for (const [index, group] of groups.entries()) {
    const children = group.children.map((child) => toCall(child.item, child.at, child.index, runId, completed));
    if (!group.exec) {
      const call = children[0];
      const end = call.at + (call.durationMs ?? 0);
      steps.push(
        stepOf(
          `step-${index}`,
          children,
          call.at > previous ? { from: previous, to: call.at } : null,
          { from: call.at, to: end },
          call.durationMs,
          { nested: false },
        ),
      );
      previous = Math.max(previous, end);
      continue;
    }
    const exec = group.exec;
    const wall = wallTimeMs(exec.item);
    const lastChild = Math.max(exec.at, ...children.map((child) => child.at));
    const toolTo = wall !== null ? exec.at + wall : lastChild;
    const toolMs = wall ?? (lastChild > exec.at ? lastChild - exec.at : null);
    const args = argumentsOf(exec.item);
    const script = scriptSource(args);
    const execCall = toCall(exec.item, exec.at, exec.index, runId, completed);
    steps.push(
      stepOf(
        `step-${index}`,
        children.length > 0 ? children : [{ ...execCall, label: (script && scriptLabel(script)) ?? execCall.label }],
        exec.at > previous ? { from: previous, to: exec.at } : null,
        { from: exec.at, to: Math.max(exec.at, toolTo) },
        toolMs,
        {
          nested: children.length > 1,
          script,
          failed: execCall.failed,
          ownScript: runId !== null && script !== null && scriptRunIds(script).includes(runId),
        },
      ),
    );
    previous = Math.max(previous, toolTo, lastChild);
  }
  return { steps, end: previous };
}

function claudeSteps(
  timed: Timed[],
  runId: number | null,
  completed: CompletedCalls,
): { steps: TraceStep[]; finals: TraceFinal[]; end: number } {
  interface Group {
    at: number;
    outputAt: number | null;
    calls: Timed[];
    after: number | null;
    trailingAt: number | null;
  }
  const groups: Group[] = [];
  const orphans: Timed[] = [];
  for (const entry of timed) {
    const type = semanticType(entry.item);
    const current = groups[groups.length - 1];
    if (type === 'model_request') {
      if (current) current.after ??= entry.at;
      groups.push({ at: entry.at, outputAt: null, calls: [], after: null, trailingAt: null });
      continue;
    }
    if (!current) {
      if (entry.item.kind === 'tool_call' && entry.item.tool) orphans.push(entry);
      continue;
    }
    if (entry.item.kind === 'tool_call' && entry.item.tool) current.calls.push(entry);
    else if (current.calls.length === 0) current.outputAt = entry.at;
    else current.trailingAt = entry.at;
  }
  const steps: TraceStep[] = [];
  const finals: TraceFinal[] = [];
  let end = timed[0]?.at ?? 0;
  for (const orphan of orphans) {
    const call = toCall(orphan.item, orphan.at, orphan.index, runId, completed);
    steps.push(
      stepOf(`orphan-${orphan.index}`, [call], null, { from: call.at, to: call.at }, call.durationMs, {
        nested: false,
      }),
    );
    end = Math.max(end, call.at);
  }
  for (const [index, group] of groups.entries()) {
    const firstCall = group.calls[0]?.at ?? null;
    const thinkEnd = Math.max(group.at, firstCall ?? group.outputAt ?? group.at);
    const think = { from: group.at, to: thinkEnd };
    if (group.calls.length === 0) {
      if (index === groups.length - 1) finals.push({ kind: 'final', key: `final-${index}`, think });
      else steps.push(stepOf(`step-${index}`, [], think, null, null, { nested: false }));
      end = Math.max(end, thinkEnd);
      continue;
    }
    const calls = group.calls.map((call) => toCall(call.item, call.at, call.index, runId, completed));
    const lastCall = calls[calls.length - 1].at;
    const back = group.after ?? group.trailingAt;
    const toolTo = back ?? lastCall;
    steps.push(
      stepOf(
        `step-${index}`,
        calls,
        think,
        { from: Math.min(firstCall!, toolTo), to: toolTo },
        back !== null ? back - firstCall! : null,
        {
          nested: calls.length > 1,
        },
      ),
    );
    end = Math.max(end, toolTo);
  }
  return { steps, finals, end };
}

function plainSteps(
  timed: Timed[],
  runId: number | null,
  completed: CompletedCalls,
): { steps: TraceStep[]; end: number } {
  let previous = timed[0]?.at ?? 0;
  const steps: TraceStep[] = [];
  for (const entry of timed) {
    if (entry.item.kind !== 'tool_call' || !entry.item.tool) continue;
    const call = toCall(entry.item, entry.at, entry.index, runId, completed);
    const end = call.at + (call.durationMs ?? 0);
    steps.push(
      stepOf(
        `step-${entry.index}`,
        [call],
        call.at > previous ? { from: previous, to: call.at } : null,
        { from: call.at, to: end },
        call.durationMs,
        { nested: false },
      ),
    );
    previous = Math.max(previous, end);
  }
  return { steps, end: previous };
}

function clipSpan(span: Span | null, start: number, end: number): Span | null {
  if (!span) return null;
  const from = Math.max(span.from, start);
  const to = Math.min(span.to, end);
  return to < from ? null : { from, to };
}

function rowSpans(row: TraceRow): Span[] {
  if (row.kind === 'step') return [row.think, row.tool].filter((span): span is Span => span !== null);
  if (row.kind === 'final') return [row.think];
  if (row.kind === 'phase') return [row.span];
  return [];
}

export function traceRowStart(row: TraceRow): number {
  return rowStart(row);
}

function rowStart(row: TraceRow): number {
  if (row.kind === 'step') return row.think?.from ?? row.tool?.from ?? row.at;
  if (row.kind === 'final') return row.think.from;
  if (row.kind === 'event') return row.at;
  return row.span.from;
}

export function idleSpans(spans: Span[], start: number, end: number): Span[] {
  const sorted = spans.filter((span) => span.to > start && span.from < end).sort((a, b) => a.from - b.from);
  const idle: Span[] = [];
  let cursor = start;
  for (const span of sorted) {
    if (span.from > cursor) idle.push({ from: cursor, to: span.from });
    cursor = Math.max(cursor, span.to);
  }
  if (cursor < end) idle.push({ from: cursor, to: end });
  return idle;
}

function tokenTotals(timed: Timed[]): { tokensIn: number | null; tokensOut: number | null } {
  const seen = new Set<string>();
  let tokensIn = 0;
  let tokensOut = 0;
  let any = false;
  for (const { item } of timed) {
    const semantic = item.semantic;
    if (semantic?.type !== 'token_usage' || !semantic.lastUsage) continue;
    if (semantic.requestId) {
      if (seen.has(semantic.requestId)) continue;
      seen.add(semantic.requestId);
    }
    const usage = semantic.lastUsage;
    const n = (key: string) => (typeof usage[key] === 'number' ? (usage[key] as number) : 0);
    tokensIn += n('input_tokens');
    tokensOut += n('output_tokens');
    any = true;
  }
  return any ? { tokensIn, tokensOut } : { tokensIn: null, tokensOut: null };
}

function modelOf(timed: Timed[]): string | null {
  for (const { item } of timed) {
    const semantic = item.semantic;
    if ((semantic?.type === 'turn_context' || semantic?.type === 'model_request') && semantic.model)
      return semantic.model;
  }
  return null;
}

const MEANINGFUL = (entry: Timed) =>
  entry.item.kind === 'agent_message' ||
  entry.item.kind === 'tool_call' ||
  semanticType(entry.item) === 'token_usage' ||
  semanticType(entry.item) === 'model_request';

function trimTurnTail(timed: Timed[], usageAt: number | null): number | null {
  const completed = timed.findIndex((entry) => semanticType(entry.item) === 'turn_completed');
  if (completed >= 0) {
    timed.splice(completed + 1);
    return timed[completed].at;
  }
  let last = -1;
  timed.forEach((entry, index) => {
    if (MEANINGFUL(entry)) last = index;
  });
  if (last < 0) return null;
  const endAt = Math.max(timed[last].at, usageAt ?? Number.NEGATIVE_INFINITY);
  for (let index = timed.length - 1; index > last; index -= 1) if (timed[index].at > endAt) timed.splice(index, 1);
  return endAt;
}

const TOOL_EVENT = /^agent\.(?:mcp-)?tool-/;

export function buildAgentTrace(input: TraceInput): AgentTrace {
  const runId = input.runId ?? null;
  const timed: Timed[] = [];
  input.items.forEach((item, index) => {
    const at = timeOf(item.timestamp);
    if (at !== null) timed.push({ item, at, index });
  });
  timed.sort((a, b) => a.at - b.at || a.index - b.index);
  const turnEnd = input.trigger !== 'run' ? trimTurnTail(timed, input.usageAt ?? null) : null;
  const completed = completedCalls(input.items);

  let steps: TraceStep[];
  let finals: TraceFinal[] = [];
  let activityEnd: number;
  if (timed.some((entry) => semanticType(entry.item) === 'model_request')) {
    ({ steps, finals, end: activityEnd } = claudeSteps(timed, runId, completed));
  } else if (timed.some((entry) => isExec(entry.item))) {
    ({ steps, end: activityEnd } = codexSteps(timed, runId, completed));
  } else {
    ({ steps, end: activityEnd } = plainSteps(timed, runId, completed));
  }
  const lastAt = timed.length > 0 ? timed[timed.length - 1].at : null;
  if (finals.length === 0 && lastAt !== null && lastAt > activityEnd) {
    const tail = timed.filter((entry) => entry.at > activityEnd);
    if (tail.some((entry) => entry.item.kind === 'agent_message' || semanticType(entry.item) === 'turn_completed'))
      finals = [{ kind: 'final', key: 'final', think: { from: activityEnd, to: lastAt } }];
  }

  const firstAt = timed[0]?.at ?? null;
  const start = input.start ?? firstAt ?? Date.now();
  const lastActivity = Math.max(
    activityEnd,
    lastAt ?? start,
    turnEnd ?? start,
    ...finals.map((final) => final.think.to),
  );
  let end = input.end ?? lastActivity;
  if (!(end > start)) end = start + SECOND;

  const clippedSteps = steps.flatMap((step) => {
    const think = clipSpan(step.think, start, end);
    const tool = clipSpan(step.tool, start, end);
    if (!think && !tool) return [];
    const cut = tool !== null && step.tool !== null && (tool.from !== step.tool.from || tool.to !== step.tool.to);
    return [
      {
        ...step,
        think,
        tool,
        thinkMs: think ? think.to - think.from : null,
        toolMs: cut ? tool.to - tool.from : step.toolMs,
      },
    ];
  });
  const clippedFinals = finals.flatMap((final) => {
    const think = clipSpan(final.think, start, end);
    return think ? [{ ...final, think }] : [];
  });

  let rows: TraceRow[] = [...clippedSteps, ...clippedFinals];
  if (clippedSteps.length === 0 && input.phases && input.phases.length > 0) {
    rows = input.phases.flatMap((phase, index) => {
      const span = clipSpan({ from: phase.from, to: Math.max(phase.from, phase.to) }, start, end);
      return span ? [{ kind: 'phase' as const, key: `phase-${index}`, name: phase.name, span }] : [];
    });
  }

  const busy = rows.flatMap(rowSpans);
  const total = end - start;
  const gaps: TraceGap[] = [];
  let queueMs: number | null = null;
  let containerMs: number | null = null;
  let unrecordedStartMs: number | null = null;
  const hostEvents = (input.events ?? []).filter((event) => event.at >= start && event.at <= end);
  const firstInside = timed.find((entry) => entry.at >= start && entry.at <= end)?.at ?? null;
  const opening = input.trigger === 'run' ? null : firstInside;
  if (opening !== null && opening - start >= SECOND) {
    const marks = (input.events ?? [])
      .filter((event) => event.kind.startsWith('container.') && event.at > start && event.at < opening)
      .sort((a, b) => a.at - b.at);
    if (marks.length > 0) {
      gaps.push({ kind: 'gap', key: 'gap-queue', span: { from: start, to: marks[0].at }, reason: 'queue' });
      gaps.push({ kind: 'gap', key: 'gap-container', span: { from: marks[0].at, to: opening }, reason: 'container' });
      queueMs = marks[0].at - start;
      containerMs = opening - marks[0].at;
    } else {
      const withEvents = hostEvents.some(
        (event) => event.at > start && event.at < opening && !TOOL_EVENT.test(event.kind),
      );
      gaps.push({
        kind: 'gap',
        key: 'gap-start',
        span: { from: start, to: opening },
        reason: input.trigger === 'schedule' ? 'beforeSchedule' : 'beforeMessage',
        withEvents,
      });
      if (!withEvents) unrecordedStartMs = opening - start;
    }
  }
  const covered = [...busy, ...gaps.map((gap) => gap.span)];
  const phaseMode = rows.length > 0 && rows.every((row) => row.kind === 'phase');
  const noRows = rows.length === 0;
  for (const idle of idleSpans(covered, start, end)) {
    const length = idle.to - idle.from;
    if (length < SECOND) continue;
    if (phaseMode || noRows || length > total * COMPRESS_SHARE)
      gaps.push({ kind: 'gap', key: `gap-${idle.from}`, span: idle, reason: 'unrecorded' });
  }
  const eventRows: TraceEvent[] =
    input.trigger === 'run'
      ? []
      : hostEvents
          .filter((event) => !event.kind.startsWith('container.') && !TOOL_EVENT.test(event.kind))
          .map((event, index) => ({
            kind: 'event' as const,
            key: `event-${event.id ?? index}`,
            at: event.at,
            eventKind: event.kind,
            summary: event.summary ?? null,
          }));
  const order = (row: TraceRow) => (row.kind === 'gap' ? 0 : row.kind === 'event' ? 1 : 2);
  rows = [...rows, ...gaps, ...eventRows].sort((a, b) => rowStart(a) - rowStart(b) || order(a) - order(b));

  const compressed = idleSpans(busy, start, end).filter((idle) => idle.to - idle.from > total * COMPRESS_SHARE);
  const compressedTotal = compressed.reduce((sum, span) => sum + span.to - span.from, 0);
  const keep = compressedTotal >= total ? [] : compressed;

  const ownSteps = clippedSteps.filter((step) => step.otherRun === null);
  const ownCalls = ownSteps.flatMap((step) => step.calls.filter((call) => call.otherRun === null));
  const calls = ownCalls.length;
  const failures = ownCalls.filter((call) => call.failed).length + ownSteps.filter((step) => step.scriptFailed).length;
  return {
    start,
    end,
    rows,
    compressed: keep,
    trigger: input.trigger,
    summary: {
      totalMs: total,
      queueMs,
      containerMs,
      unrecordedStartMs,
      steps: ownSteps.length,
      calls,
      unknown: ownCalls.filter((call) => call.noResult).length,
      failures,
      retries: timed.filter((entry) => semanticType(entry.item) === 'model_retry').length,
      model: modelOf(timed),
      ...tokenTotals(timed.filter((entry) => entry.at >= start && entry.at <= end)),
    },
  };
}

export interface TraceScale {
  x: (time: number) => number;
  width: number;
}

export function traceScale(trace: Pick<AgentTrace, 'start' | 'end' | 'compressed'>, width: number): TraceScale {
  const bands = [...trace.compressed].sort((a, b) => a.from - b.from);
  const band = bands.length > 0 ? Math.min(COMPRESSED_PX, (width * 0.5) / bands.length) : 0;
  const squeezed = bands.reduce((sum, span) => sum + span.to - span.from, 0);
  const real = Math.max(1, trace.end - trace.start - squeezed);
  const ratio = Math.max(0, width - band * bands.length) / real;
  const x = (time: number): number => {
    const t = Math.min(Math.max(time, trace.start), trace.end);
    let px = 0;
    let cursor = trace.start;
    for (const span of bands) {
      if (t <= span.from) break;
      px += (span.from - cursor) * ratio;
      if (t < span.to) return px + ((t - span.from) / (span.to - span.from)) * band;
      px += band;
      cursor = span.to;
    }
    return px + (t - cursor) * ratio;
  };
  return { x, width };
}

export function barBox(scale: TraceScale, span: Span): { left: number; width: number } {
  const left = scale.x(span.from);
  const width = Math.max(MIN_BAR_PX, scale.x(span.to) - left);
  return { left: Math.min(left, Math.max(0, scale.width - width)), width };
}

const START_LABEL_PX = 60;
const TICK_STEPS = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].map((seconds) => seconds * SECOND);

export function traceTicks(
  trace: Pick<AgentTrace, 'start' | 'end' | 'compressed'>,
  scale: TraceScale,
  minGap = 48,
): Array<{ offsetMs: number; x: number }> {
  const real = trace.end - trace.start - trace.compressed.reduce((sum, span) => sum + span.to - span.from, 0);
  const pxPerMs = real > 0 ? scale.width / Math.max(real, 1) : 0;
  const step = TICK_STEPS.find((candidate) => candidate * pxPerMs >= minGap) ?? TICK_STEPS[TICK_STEPS.length - 1];
  const ticks: Array<{ offsetMs: number; x: number }> = [];
  for (let offset = step; trace.start + offset < trace.end; offset += step) {
    const time = trace.start + offset;
    if (trace.compressed.some((span) => time > span.from && time < span.to)) continue;
    const x = scale.x(time);
    if (x < START_LABEL_PX) continue;
    if (ticks.length > 0 && x - ticks[ticks.length - 1].x < minGap / 2) continue;
    ticks.push({ offsetMs: offset, x });
  }
  return ticks;
}

export type AfterFailure =
  | { kind: 'retry'; step: number; label: string }
  | { kind: 'next'; step: number; label: string }
  | { kind: 'final' }
  | { kind: 'none' };

export function afterFailure(trace: AgentTrace, callKey: string): AfterFailure {
  const steps = trace.rows.filter((row): row is TraceStep => row.kind === 'step');
  const flat = steps.flatMap((step, index) => step.calls.map((call) => ({ call, step: index + 1 })));
  const position = flat.findIndex((entry) => entry.call.key === callKey);
  if (position < 0) return { kind: 'none' };
  const failed = flat[position].call;
  const next = flat[position + 1];
  if (next) {
    const same = next.call.tool === failed.tool && next.call.op === failed.op;
    return { kind: same ? 'retry' : 'next', step: next.step, label: next.call.label };
  }
  return trace.rows.some((row) => row.kind === 'final') ? { kind: 'final' } : { kind: 'none' };
}
