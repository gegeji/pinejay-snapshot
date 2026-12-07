import type { TranscriptItem } from './transcript.js';

export interface TraceBindingRow {
  id: string;
  seq: number | null;
  taskDueMs?: number | null;
}

const TASK_PROMPT_MARK = '[SCHEDULED TASK]';
const TASK_DUE_SLACK_MS = 60_000;

function isTaskPrompt(item: TranscriptItem): boolean {
  if (item.kind === 'user_message') return envelopeKey(item) === null && (item.text ?? '').includes(TASK_PROMPT_MARK);
  const semantic = item.semantic;
  return (
    semantic?.type === 'prompt_context' &&
    semantic.role === 'user' &&
    semantic.sections.some((section) => section.text.includes(TASK_PROMPT_MARK))
  );
}

export interface TraceBinding {
  byInbound: Map<string, number[]>;
  unbound: number[];
  mergedInto: Map<string, string>;
  foreignEnvelopeIds: string[];
}

function envelopeKey(item: TranscriptItem): string | null {
  if (item.kind !== 'user_message' || item.semantic?.type !== 'message_envelope') return null;
  return item.semantic.messageId;
}

function scopeOf(item: TranscriptItem): string {
  return `${item.source ?? ''}:${item.providerTurnId ?? ''}`;
}

export function bindTraceToTurns(
  rows: readonly TraceBindingRow[],
  items: readonly TranscriptItem[],
  timelineOf: (index: number) => string = () => '',
): TraceBinding {
  const inboundByEnvelope = new Map<string, string>();
  for (const row of rows) {
    inboundByEnvelope.set(row.id, row.id);
    if (row.seq !== null && row.seq !== undefined) inboundByEnvelope.set(String(row.seq), row.id);
  }

  const scopeMembers = new Map<string, string[]>();
  const scopeForeign = new Map<string, string[]>();
  for (const item of items) {
    if (!item.providerTurnId) continue;
    const key = envelopeKey(item);
    if (!key) continue;
    const match = inboundByEnvelope.get(key);
    const scope = scopeOf(item);
    if (match) scopeMembers.set(scope, [...(scopeMembers.get(scope) ?? []), match]);
    else scopeForeign.set(scope, [...(scopeForeign.get(scope) ?? []), key]);
  }
  const providerBindings = new Map<string, string>();
  const mergedInto = new Map<string, string>();
  const foreignEnvelopeIds: string[] = [];
  for (const [scope, members] of scopeMembers) {
    const owner = members.at(-1)!;
    providerBindings.set(scope, owner);
    for (const member of members) if (member !== owner) mergedInto.set(member, owner);
    foreignEnvelopeIds.push(...(scopeForeign.get(scope) ?? []));
  }

  const taskRows = rows
    .filter((row): row is TraceBindingRow & { taskDueMs: number } => typeof row.taskDueMs === 'number')
    .sort((a, b) => a.taskDueMs - b.taskDueMs);
  const claimed = new Set<string>(providerBindings.values());
  const claimTask = (item: TranscriptItem): string | null => {
    const at = item.timestamp ? Date.parse(item.timestamp) : Number.NaN;
    if (!Number.isFinite(at)) return null;
    for (let index = taskRows.length - 1; index >= 0; index -= 1) {
      const row = taskRows[index];
      if (row.taskDueMs > at + TASK_DUE_SLACK_MS) continue;
      if (claimed.has(row.id)) return null;
      claimed.add(row.id);
      return row.id;
    }
    return null;
  };
  if (taskRows.length > 0) {
    const prompts = items
      .filter((item) => item.providerTurnId && !providerBindings.has(scopeOf(item)) && isTaskPrompt(item))
      .sort((a, b) => Date.parse(a.timestamp ?? '') - Date.parse(b.timestamp ?? ''));
    for (const prompt of prompts) {
      const scope = scopeOf(prompt);
      if (providerBindings.has(scope)) continue;
      const owner = claimTask(prompt);
      if (owner) providerBindings.set(scope, owner);
    }
  }

  const byInbound = new Map<string, number[]>();
  const unbound: number[] = [];
  const push = (inboundId: string, index: number) => {
    const list = byInbound.get(inboundId);
    if (list) list.push(index);
    else byInbound.set(inboundId, [index]);
  };
  const states = new Map<string, { active: string | null; prefix: number[] }>();

  const nextProviderScope: Array<string | null> = new Array(items.length).fill(null);
  const following = new Map<string, string>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const timeline = timelineOf(index);
    if (items[index].providerTurnId) following.set(timeline, scopeOf(items[index]));
    else nextProviderScope[index] = following.get(timeline) ?? null;
  }
  const settleUnbound = (index: number) => {
    const scope = nextProviderScope[index];
    const owner = scope ? providerBindings.get(scope) : undefined;
    if (owner) push(owner, index);
    else unbound.push(index);
  };

  items.forEach((item, index) => {
    if (item.providerTurnId) {
      const match = providerBindings.get(scopeOf(item));
      if (match) push(match, index);
      else unbound.push(index);
      return;
    }
    const timeline = timelineOf(index);
    let state = states.get(timeline);
    if (!state) {
      state = { active: null, prefix: [] };
      states.set(timeline, state);
    }
    if (item.semantic?.type === 'session_metadata') {
      state.prefix.forEach(settleUnbound);
      unbound.push(index);
      state.prefix = [];
      state.active = null;
      return;
    }
    if (item.semantic?.type === 'turn_started') {
      state.prefix.forEach(settleUnbound);
      state.active = null;
      state.prefix = [index];
      return;
    }
    const key = envelopeKey(item);
    const matched = key
      ? (inboundByEnvelope.get(key) ?? null)
      : taskRows.length > 0 && isTaskPrompt(item)
        ? claimTask(item)
        : null;
    if (key && !matched) {
      state.prefix.forEach(settleUnbound);
      state.prefix = [];
      state.active = null;
    }
    if (matched) {
      state.active = matched;
      for (const queued of state.prefix) push(matched, queued);
      state.prefix = [];
      push(matched, index);
      return;
    }
    if (state.active) push(state.active, index);
    else state.prefix.push(index);
  });
  for (const state of states.values()) state.prefix.forEach(settleUnbound);
  unbound.sort((a, b) => a - b);
  for (const list of byInbound.values()) list.sort((a, b) => a - b);
  return { byInbound, unbound, mergedInto, foreignEnvelopeIds: [...new Set(foreignEnvelopeIds)] };
}

export const TURN_TRACE_BUDGET_BYTES = 512 * 1024;
const ITEM_STRING_CAP_CHARS = 64 * 1024;
const ITEM_BUDGET_BYTES = 128 * 1024;
const COPY_ITEM_BUDGET_BYTES = 32 * 1024;
const COPY_TEXT_CAP_CHARS = 16 * 1024;

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

function capString(value: string | null | undefined): { value: string | null | undefined; cut: boolean } {
  if (typeof value !== 'string' || value.length <= ITEM_STRING_CAP_CHARS) return { value, cut: false };
  return { value: value.slice(0, ITEM_STRING_CAP_CHARS), cut: true };
}

export function shrinkTraceItem(item: TranscriptItem): TranscriptItem {
  const copyType = item.semantic?.type;
  const isCopy = copyType === 'model_request_shape' || copyType === 'model_request_message';
  const limit = isCopy ? COPY_ITEM_BUDGET_BYTES : ITEM_BUDGET_BYTES;
  if (byteSize(item) <= limit) return item;
  const next: TranscriptItem = { ...item, truncated: true };
  if (next.semantic?.type === 'model_request_shape' && next.semantic.systemText.length > COPY_TEXT_CAP_CHARS) {
    next.semantic = { ...next.semantic, systemText: next.semantic.systemText.slice(0, COPY_TEXT_CAP_CHARS) };
  } else if (next.semantic?.type === 'model_request_message' && next.semantic.text.length > COPY_TEXT_CAP_CHARS) {
    next.semantic = { ...next.semantic, text: next.semantic.text.slice(0, COPY_TEXT_CAP_CHARS) };
  }
  if (next.semantic) delete next.raw;
  else next.raw = capString(next.raw).value ?? undefined;
  next.text = capString(next.text).value ?? undefined;
  if (next.tool) {
    next.tool = {
      ...next.tool,
      arguments: capString(next.tool.arguments).value ?? '',
      output: capString(next.tool.output).value ?? null,
    };
    if (byteSize(next.tool.argumentsValue) > ITEM_STRING_CAP_CHARS) delete next.tool.argumentsValue;
    if (byteSize(next.tool.outputValue) > ITEM_STRING_CAP_CHARS) delete next.tool.outputValue;
  }
  if (byteSize(next) > limit && next.semantic && 'data' in next.semantic) {
    next.semantic = { ...next.semantic, data: {} } as TranscriptItem['semantic'];
  }
  if (byteSize(next) > limit && next.messageData !== undefined) delete next.messageData;
  return next;
}

export function budgetTurnTrace(
  items: readonly TranscriptItem[],
  budget = TURN_TRACE_BUDGET_BYTES,
): { items: TranscriptItem[]; omittedItems: number } {
  const copyBudget = Math.floor(budget / 4);
  const kept: TranscriptItem[] = [];
  let used = 0;
  let copiesUsed = 0;
  let skippedCopies = 0;
  for (const [index, item] of items.entries()) {
    const shrunk = shrinkTraceItem(item);
    const size = byteSize(shrunk);
    if (isRequestCopy(shrunk)) {
      if (copiesUsed + size > copyBudget || used + size > budget) {
        skippedCopies += 1;
        continue;
      }
      copiesUsed += size;
    } else if (used + size > budget) {
      return { items: kept, omittedItems: skippedCopies + items.length - index };
    }
    kept.push(shrunk);
    used += size;
  }
  return { items: kept, omittedItems: skippedCopies };
}

function isRequestCopy(item: TranscriptItem): boolean {
  const type = item.semantic?.type;
  return type === 'model_request_shape' || type === 'model_request_message';
}
