import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { createHash } from 'node:crypto';
import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { MessageRef } from '../../shared/i18n/messages.js';
import type * as Wire from '../../shared/contracts/shared/session-detail-wire.js';

export type { TranscriptSkipped } from '../../shared/contracts/shared/session-detail-wire.js';
export type TranscriptPromptSection = Wire.TranscriptPromptSection<MessageRef>;
export type TranscriptSemanticRecord = Wire.TranscriptSemanticRecord<MessageRef>;
export type TranscriptItem = Wire.TranscriptItem<MessageRef>;
type TranscriptSkipped = Wire.TranscriptSkipped;

export type TranscriptReadError = Wire.SessionReadError<ProductFailure>;

export interface ParsedTranscript {
  items: TranscriptItem[];
  skipped: TranscriptSkipped;
  readErrors: TranscriptReadError[];
}

export interface SessionTranscript extends ParsedTranscript {
  files: string[];
  hasMore: boolean;
  nextCursor: string | null;
}

const TRANSCRIPT_PAGE_READ_BUDGET_BYTES = 4 * 1024 * 1024;

interface TranscriptCursorV1 {
  v: 1;
  f: string;
  e: number;
  s: number;
  d?: string;
}

export class TranscriptCursorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptCursorError';
  }
}

const CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call']);
const OUTPUT_TYPES: Record<string, true> = {
  function_call_output: true,
  custom_tool_call_output: true,
  tool_search_output: true,
};

function sourceString(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  return JSON.stringify(v);
}

function messageText(value: unknown): { text: string; messageData?: unknown } {
  if (typeof value === 'string') return { text: value };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of ['text', 'message', 'content']) {
      if (typeof record[key] === 'string') return { text: record[key] as string, messageData: value };
    }
  }
  return { text: '结构化消息', messageData: value };
}

export function parseJsonish(value: unknown, depth = 0): unknown | undefined {
  if (depth > 6) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return undefined;
    try {
      return parseJsonish(JSON.parse(trimmed) as unknown, depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) return value.map((item) => parseJsonish(item, depth + 1) ?? item);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        parseJsonish(item, depth + 1) ?? item,
      ]),
    );
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  return typeof record[key] === 'string' ? (record[key] as string) : null;
}

function recordField(record: Record<string, unknown>, key: string): Record<string, unknown> | null {
  return asRecord(record[key]);
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  return typeof record[key] === 'number' ? (record[key] as number) : null;
}

function durationMilliseconds(payload: Record<string, unknown>): number | null {
  const duration = recordField(payload, 'duration');
  if (!duration) return null;
  const seconds = numberField(duration, 'secs');
  const nanos = numberField(duration, 'nanos');
  if (seconds === null && nanos === null) return null;
  return (seconds ?? 0) * 1000 + (nanos ?? 0) / 1_000_000;
}

function mcpResultStatus(result: unknown): 'success' | 'failure' | 'unknown' {
  const resultRecord = asRecord(result);
  if (!resultRecord) return 'unknown';
  if (Object.hasOwn(resultRecord, 'Err')) return 'failure';
  if (Object.hasOwn(resultRecord, 'Ok')) {
    return recordField(resultRecord, 'Ok')?.isError === true ? 'failure' : 'success';
  }
  return 'unknown';
}

function decodeXmlText(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function tagText(source: string, tag: string): string | null {
  const match = source.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlText(match[1].trim()) : null;
}

function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const match of source.matchAll(/([\w:-]+)=(?:"([^"]*)"|'([^']*)')/g)) {
    attributes[match[1]] = decodeXmlText(match[2] ?? match[3] ?? '');
  }
  return attributes;
}

function contentTexts(payload: Record<string, unknown>, contentType: 'input_text' | 'output_text'): string[] {
  if (!Array.isArray(payload.content)) return [];
  return payload.content.flatMap((item) => {
    const record = asRecord(item);
    return record && record.type === contentType && typeof record.text === 'string' ? [record.text] : [];
  });
}

function promptSection(text: string): TranscriptPromptSection {
  if (text.includes('<permissions instructions>'))
    return {
      kind: 'permissions',
      title: '运行权限',
      titleMessage: { key: 'sessions.reader.prompt.permissions', params: {} },
      text,
    };
  if (text.includes('<apps_instructions>'))
    return { kind: 'apps', title: 'Apps 规则', titleMessage: { key: 'sessions.reader.prompt.apps', params: {} }, text };
  if (text.includes('<skills_instructions>'))
    return {
      kind: 'skills',
      title: 'Skills 规则',
      titleMessage: { key: 'sessions.reader.prompt.skills', params: {} },
      text,
    };
  if (text.includes('<plugins_instructions>'))
    return {
      kind: 'plugins',
      title: 'Plugins 规则',
      titleMessage: { key: 'sessions.reader.prompt.plugins', params: {} },
      text,
    };
  if (text.includes('You are a NanoClaw agent') || text.includes('Composed at spawn')) {
    return {
      kind: 'agent_instructions',
      title: 'Agent 指令',
      titleMessage: { key: 'sessions.reader.prompt.agentInstructions', params: {} },
      text,
    };
  }
  return {
    kind: 'developer',
    title: '开发者指令',
    titleMessage: { key: 'sessions.reader.prompt.developer', params: {} },
    text,
  };
}

export function environmentRecord(role: string, text: string): TranscriptSemanticRecord | null {
  if (!text.includes('<environment_context>')) return null;
  const roots = [...text.matchAll(/<root>([\s\S]*?)<\/root>/g)].map((match) => decodeXmlText(match[1].trim()));
  const permissionMatch = text.match(/<permission_profile\s+([^>]*)>/);
  const fileSystemMatch = text.match(/<file_system\s+([^>]*)\/?\s*>/);
  return {
    type: 'environment_context',
    role,
    cwd: tagText(text, 'cwd'),
    shell: tagText(text, 'shell'),
    currentDate: tagText(text, 'current_date'),
    timezone: tagText(text, 'timezone'),
    workspaceRoots: roots,
    permissionProfile: permissionMatch ? (parseAttributes(permissionMatch[1]).type ?? null) : null,
    fileSystem: fileSystemMatch ? (parseAttributes(fileSystemMatch[1]).type ?? null) : null,
    sourceText: text,
  };
}

export function messageEnvelopes(
  role: string,
  text: string,
): Array<{ text: string; semantic: TranscriptSemanticRecord }> {
  const contextMatch = text.match(/<context\s+([^>]*)\/?\s*>/);
  const contextAttrs = contextMatch ? parseAttributes(contextMatch[1]) : {};
  return [...text.matchAll(/<message\s+([^>]*)>([\s\S]*?)<\/message>/g)].map((messageMatch) => {
    const messageAttrs = parseAttributes(messageMatch[1]);
    return {
      text: decodeXmlText(messageMatch[2].trim()),
      semantic: {
        type: 'message_envelope',
        role,
        messageId: messageAttrs.id ?? null,
        source: messageAttrs.from ?? null,
        sender: messageAttrs.sender ?? null,
        messageTime: messageAttrs.time ?? null,
        timezone: contextAttrs.timezone ?? null,
      },
    };
  });
}

function turnContext(payload: Record<string, unknown>): TranscriptSemanticRecord {
  const collaboration = recordField(payload, 'collaboration_mode');
  return {
    type: 'turn_context',
    turnId: stringField(payload, 'turn_id'),
    cwd: stringField(payload, 'cwd'),
    workspaceRoots: Array.isArray(payload.workspace_roots)
      ? payload.workspace_roots.filter((item): item is string => typeof item === 'string')
      : [],
    currentDate: stringField(payload, 'current_date'),
    timezone: stringField(payload, 'timezone'),
    approvalPolicy: stringField(payload, 'approval_policy'),
    sandboxPolicy: recordField(payload, 'sandbox_policy'),
    permissionProfile: recordField(payload, 'permission_profile'),
    model: stringField(payload, 'model'),
    reasoningEffort: collaboration
      ? stringField(recordField(collaboration, 'settings') ?? {}, 'reasoning_effort')
      : null,
    collaborationMode: collaboration ? stringField(collaboration, 'mode') : null,
    realtimeActive: typeof payload.realtime_active === 'boolean' ? payload.realtime_active : null,
    summaryMode: stringField(payload, 'summary'),
    data: payload,
  };
}

export function parseRolloutJsonl(content: string, source = 'rollout'): ParsedTranscript {
  return parseRolloutContent(content, source, null);
}

export function parseRolloutJsonlWithOffsets(
  content: string,
  source = 'rollout',
): ParsedTranscript & { offsets: number[] } {
  const offsets: number[] = [];
  return { ...parseRolloutContent(content, source, offsets), offsets };
}

function parseRolloutContent(content: string, source: string, offsets: number[] | null): ParsedTranscript {
  const items: TranscriptItem[] = [];
  const skipped: TranscriptSkipped = { encryptedReasoning: 0 };
  const readErrors: TranscriptReadError[] = [];
  const openCalls = new Map<string, TranscriptItem>();
  let providerTurnId: string | null = null;
  const recordCopies = new Map<string, string>();
  let pendingProviderMessage: { kind: TranscriptItem['kind']; text: string | null } | null = null;
  let nextLineOffset = 0;

  for (const rawLine of content.split('\n')) {
    const lineOffset = nextLineOffset;
    if (offsets) nextLineOffset += Buffer.byteLength(rawLine, 'utf8') + 1;
    const consumedProviderMessage: { kind: TranscriptItem['kind']; text: string | null } | null =
      pendingProviderMessage;
    pendingProviderMessage = null;
    const lineText = rawLine.trim();
    if (lineText === '') continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(lineText) as Record<string, unknown>;
    } catch (err) {
      readErrors.push({
        source,
        failure: productFailure('session_trace_read_failed', {}),
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : null;
    let lineType = obj.type;
    let payload = asRecord(obj.payload) ?? {};
    let payloadType = typeof payload.type === 'string' ? payload.type : null;
    if (lineType === 'session_meta') providerTurnId = null;
    if (typeof payload.turn_id === 'string') providerTurnId = payload.turn_id;
    else if (lineType === 'turn_context' && typeof payload.id === 'string') providerTurnId = payload.id;
    const callKey = (id: string) => `${providerTurnId ?? ''}:${id}`;
    let emittedCount = 0;
    const emit = (item: TranscriptItem): void => {
      item.source = source;
      item.providerTurnId = providerTurnId;
      item.id = item.tool?.callId
        ? `codex:${source}:${callKey(item.tool.callId)}`
        : item.semantic?.type === 'token_usage' && item.semantic.requestId
          ? `codex:${source}:${providerTurnId}:request:${item.semantic.requestId}`
          : `codex:${source}:${createHash('sha256').update(lineText).digest('hex')}:${emittedCount++}`;
      const readable = item.text ?? (item.semantic?.type === 'reasoning_summary' ? item.semantic.text : null);
      if (readable && providerTurnId) {
        const format =
          obj.type === 'event_msg' && asRecord(obj.payload)?.type === 'item_completed' ? 'completed' : 'response';
        const key = `${providerTurnId}:${item.kind}:${item.semantic?.type ?? ''}:${readable}`;
        const previous = recordCopies.get(key);
        if (previous && previous !== format) return;
        recordCopies.set(key, format);
      }
      items.push(item);
      offsets?.push(lineOffset);
    };
    if (lineType === 'token_usage_record') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'token_usage',
          requestId: stringField(payload, 'response_id'),
          lastUsage: recordField(payload, 'usage'),
          turnUsage: recordField(payload, 'turn_token_usage'),
          totalUsage: recordField(payload, 'thread_token_usage'),
          modelContextWindow: numberField(payload, 'model_context_window'),
          rateLimits: null,
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'item_completed') {
      const completed = recordField(payload, 'item') ?? {};
      const completedType = stringField(completed, 'type');
      const callId = stringField(completed, 'id');
      if (completedType === 'Reasoning') {
        const text =
          readableReasoning(completed.summary_text) ||
          readableReasoning(completed.summary) ||
          readableReasoning(completed.raw_content);
        if (text) emit({ kind: 'other', timestamp, raw: lineText, semantic: { type: 'reasoning_summary', text } });
        else if (completed.encrypted_content) skipped.encryptedReasoning += 1;
        continue;
      }
      if (completedType === 'ContextCompaction') {
        emit({
          kind: 'other',
          timestamp,
          raw: lineText,
          semantic: { type: 'context_compacted', data: completed },
        });
        continue;
      }
      if (['McpToolCall', 'CommandExecution', 'FileChange', 'ImageView'].includes(completedType ?? '')) {
        const input = completed.arguments ?? completed.command ?? completed.changes ?? completed.path;
        const output =
          completed.result ??
          completed.formatted_output ??
          completed.aggregated_output ??
          completed.output ??
          completed.stdout;
        const status =
          completed.status === 'failed' ||
          completed.status === 'error' ||
          (typeof completed.exit_code === 'number' && completed.exit_code !== 0) ||
          asRecord(completed.result)?.isError === true
            ? 'failure'
            : completed.status === 'completed' || completed.status === 'success' || completed.exit_code === 0
              ? 'success'
              : 'unknown';
        const tool: NonNullable<TranscriptItem['tool']> = {
          name:
            stringField(completed, 'tool') ??
            (completedType === 'CommandExecution'
              ? 'command'
              : completedType === 'FileChange'
                ? 'apply_patch'
                : (completedType ?? 'tool')),
          callId,
          arguments: sourceString(input),
          argumentsValue: parseJsonish(input) ?? input,
          output: output === undefined ? null : sourceString(output),
          outputValue: parseJsonish(output) ?? output,
          status,
          durationMs: durationMilliseconds(completed),
        };
        const previous = callId ? openCalls.get(callKey(callId)) : undefined;
        if (previous?.tool) {
          previous.tool = { ...previous.tool, ...tool };
        } else {
          const item: TranscriptItem = { kind: 'tool_call', timestamp, tool, raw: lineText };
          emit(item);
          if (callId) openCalls.set(callKey(callId), item);
        }
        continue;
      }
      if (completedType === 'UserMessage' || completedType === 'AgentMessage') {
        const content = Array.isArray(completed.content)
          ? completed.content
          : [{ text: completed.text ?? completed.content }];
        lineType = 'response_item';
        payloadType = 'message';
        payload = {
          ...completed,
          role: completedType === 'UserMessage' ? 'user' : 'assistant',
          content: content.map((part) => ({
            ...asRecord(part),
            text: typeof part === 'string' ? part : asRecord(part)?.text,
            type: completedType === 'UserMessage' ? 'input_text' : 'output_text',
          })),
        };
      }
    }

    if (lineType === 'session_meta') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'session_metadata',
          sessionId: stringField(payload, 'session_id') ?? stringField(payload, 'id'),
          cwd: stringField(payload, 'cwd'),
          originator: stringField(payload, 'originator'),
          cliVersion: stringField(payload, 'cli_version'),
          source: stringField(payload, 'source'),
          modelProvider: stringField(payload, 'model_provider'),
          historyMode: stringField(payload, 'history_mode'),
          contextWindow: recordField(payload, 'context_window'),
          baseInstructions: payload.base_instructions,
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'world_state') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'world_state',
          full: typeof payload.full === 'boolean' ? payload.full : null,
          state: recordField(payload, 'state'),
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'compacted') {
      const replacementHistory = Array.isArray(payload.replacement_history) ? payload.replacement_history : [];
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'compaction_snapshot',
          message: stringField(payload, 'message'),
          replacementHistory,
          windowId:
            typeof payload.window_id === 'number' || typeof payload.window_id === 'string' ? payload.window_id : null,
          hasEncryptedContent:
            (typeof payload.encrypted_content === 'string' && payload.encrypted_content.length > 0) ||
            replacementHistory.some((entry) => typeof asRecord(entry)?.encrypted_content === 'string'),
          data: payload,
        },
      });
      continue;
    }

    if (lineType === 'event_msg' && payloadType === 'user_message') {
      if (consumedProviderMessage?.kind === 'user_message') continue;
      emit({ kind: 'user_message', timestamp, ...messageText(payload.message) });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'agent_message') {
      const message = messageText(payload.message);
      if (
        consumedProviderMessage?.kind === 'agent_message' &&
        (consumedProviderMessage.text === null || consumedProviderMessage.text === message.text)
      ) {
        continue;
      }
      emit({ kind: 'agent_message', timestamp, ...message });
      pendingProviderMessage = { kind: 'agent_message', text: message.text };
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'task_started') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'turn_started',
          turnId: stringField(payload, 'turn_id'),
          startedAt:
            typeof payload.started_at === 'number' || typeof payload.started_at === 'string'
              ? payload.started_at
              : null,
          modelContextWindow: typeof payload.model_context_window === 'number' ? payload.model_context_window : null,
          collaborationMode: stringField(payload, 'collaboration_mode_kind'),
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'mcp_tool_call_end') {
      const invocation = recordField(payload, 'invocation');
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'mcp_tool_completed',
          callId: stringField(payload, 'call_id'),
          server: invocation ? stringField(invocation, 'server') : null,
          tool: invocation ? stringField(invocation, 'tool') : null,
          arguments: invocation?.arguments,
          durationMs: durationMilliseconds(payload),
          status: mcpResultStatus(payload.result),
          result: payload.result,
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'token_count') {
      const info = recordField(payload, 'info');
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'token_usage',
          lastUsage: info ? recordField(info, 'last_token_usage') : null,
          totalUsage: info ? recordField(info, 'total_token_usage') : null,
          modelContextWindow: info ? numberField(info, 'model_context_window') : null,
          rateLimits: recordField(payload, 'rate_limits'),
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'task_complete') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'turn_completed',
          turnId: stringField(payload, 'turn_id'),
          completedAt:
            typeof payload.completed_at === 'number' || typeof payload.completed_at === 'string'
              ? payload.completed_at
              : null,
          durationMs: numberField(payload, 'duration_ms'),
          timeToFirstTokenMs: numberField(payload, 'time_to_first_token_ms'),
          lastAgentMessage: null,
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'thread_settings_applied') {
      const settings = recordField(payload, 'thread_settings') ?? {};
      const collaboration = recordField(settings, 'collaboration_mode');
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'thread_settings',
          model: stringField(settings, 'model'),
          modelProvider: stringField(settings, 'model_provider_id'),
          approvalPolicy: stringField(settings, 'approval_policy'),
          approvalsReviewer: stringField(settings, 'approvals_reviewer'),
          permissionProfile: recordField(settings, 'permission_profile'),
          cwd: stringField(settings, 'cwd'),
          reasoningEffort: stringField(settings, 'reasoning_effort'),
          personality: stringField(settings, 'personality'),
          collaborationMode: collaboration ? stringField(collaboration, 'mode') : null,
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'context_compacted') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: { type: 'context_compacted', data: payload },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'patch_apply_end') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'patch_applied',
          callId: stringField(payload, 'call_id'),
          turnId: stringField(payload, 'turn_id'),
          success: typeof payload.success === 'boolean' ? payload.success : null,
          status: stringField(payload, 'status'),
          stdout: stringField(payload, 'stdout'),
          stderr: stringField(payload, 'stderr'),
          changes: recordField(payload, 'changes'),
          data: payload,
        },
      });
      continue;
    }
    if (lineType === 'event_msg' && payloadType === 'web_search_end') {
      emit({
        kind: 'other',
        timestamp,
        raw: lineText,
        semantic: {
          type: 'web_search_completed',
          callId: stringField(payload, 'call_id'),
          query: stringField(payload, 'query'),
          action: recordField(payload, 'action'),
          data: payload,
        },
      });
      continue;
    }

    if (lineType === 'turn_context') {
      emit({ kind: 'other', timestamp, raw: lineText, semantic: turnContext(payload) });
      continue;
    }

    if (lineType === 'response_item' && payloadType !== null) {
      if (payloadType === 'reasoning') {
        const text = readableReasoning(payload.summary) || readableReasoning(payload.content);
        if (text) emit({ kind: 'other', timestamp, raw: lineText, semantic: { type: 'reasoning_summary', text } });
        else if (payload.encrypted_content) skipped.encryptedReasoning += 1;
        continue;
      }
      if (CALL_TYPES.has(payloadType)) {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
        const argumentsSource = payload.arguments ?? payload.input ?? payload.action ?? '';
        const argumentsValue = parseJsonish(argumentsSource);
        const item: TranscriptItem = {
          kind: 'tool_call',
          timestamp,
          tool: {
            name: typeof payload.name === 'string' ? payload.name : payloadType,
            callId,
            arguments: sourceString(argumentsSource),
            ...(argumentsValue !== undefined ? { argumentsValue } : {}),
            output: null,
          },
        };
        const previous = callId ? openCalls.get(callKey(callId)) : undefined;
        if (!previous) {
          emit(item);
          if (callId) openCalls.set(callKey(callId), item);
        }
        continue;
      }
      if (payloadType in OUTPUT_TYPES) {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : null;
        const call = callId ? openCalls.get(callKey(callId)) : undefined;
        const outputSource = payload.output ?? payload.tools ?? '';
        const output = sourceString(outputSource);
        const outputValue = parseJsonish(outputSource);
        if (call?.tool && call.tool.status === undefined) {
          call.tool.output = output;
          if (outputValue !== undefined) call.tool.outputValue = outputValue;
        } else if (!call?.tool) {
          emit({ kind: 'other', timestamp, raw: lineText });
        }
        continue;
      }
      if (payloadType === 'message') {
        const role = stringField(payload, 'role') ?? 'unknown';
        const texts = contentTexts(payload, 'input_text');
        const outputTexts = contentTexts(payload, 'output_text');
        if (role === 'assistant' && outputTexts.length > 0) {
          const text = outputTexts.join('\n\n');
          if (
            consumedProviderMessage?.kind === 'agent_message' &&
            (consumedProviderMessage.text === null || consumedProviderMessage.text === text)
          ) {
            continue;
          }
          emit({ kind: 'agent_message', timestamp, text });
          pendingProviderMessage = { kind: 'agent_message', text };
          continue;
        }
        const joined = texts.join('\n\n');
        const environment = environmentRecord(role, joined);
        if (environment) {
          emit({ kind: 'other', timestamp, raw: lineText, semantic: environment });
          continue;
        }
        const envelopes = messageEnvelopes(role, joined);
        if (envelopes.length > 0) {
          const kind = role === 'assistant' ? 'agent_message' : 'user_message';
          for (const envelope of envelopes) {
            emit({ kind, timestamp, text: envelope.text, semantic: envelope.semantic });
          }
          pendingProviderMessage = { kind, text: null };
          continue;
        }
        if (obj.type === 'event_msg' && asRecord(asRecord(obj.payload)?.item)?.type === 'UserMessage' && joined) {
          emit({ kind: 'user_message', timestamp, text: joined, raw: lineText });
          continue;
        }
        emit({
          kind: 'other',
          timestamp,
          raw: lineText,
          semantic: { type: 'prompt_context', role, sections: texts.map(promptSection) },
        });
        continue;
      }
    }

    emit({
      kind: 'other',
      timestamp,
      raw: lineText,
      semantic: {
        type: 'unknown',
        recordType: [String(lineType ?? 'unknown'), payloadType].filter(Boolean).join('.'),
        data: obj,
      },
    });
  }

  return { items, skipped, readErrors };
}

function readableReasoning(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!Array.isArray(value)) return '';
  return value
    .flatMap((part) =>
      typeof part === 'string'
        ? [part]
        : typeof asRecord(part)?.text === 'string'
          ? [asRecord(part)!.text as string]
          : [],
    )
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

export interface RolloutFile {
  path: string;
  name: string;
  relativePath: string;
  canonicalName: string;
  startKey: string;
  size: number;
}

const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl(?:\.rotated-.+)?$/;

function rolloutStartKey(name: string): string {
  return name.match(/^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-/)?.[1] ?? name;
}

export function canonicalRolloutName(name: string): string {
  return name.replace(/\.jsonl(?:\.rotated-.+)?$/, '.jsonl');
}

function compareStableText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export function listRolloutFiles(sessionDir: string, options: { strict?: boolean } = {}): RolloutFile[] {
  const strict = options.strict === true;
  const root = join(sessionDir, 'codex', 'sessions');
  const found: RolloutFile[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (strict && !isNotFound(err)) throw err;
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (ROLLOUT_FILE_RE.test(entry.name)) {
        try {
          found.push({
            path: p,
            name: entry.name,
            relativePath: relative(root, p),
            canonicalName: canonicalRolloutName(entry.name),
            startKey: rolloutStartKey(entry.name),
            size: statSync(p).size,
          });
        } catch (err) {
          if (strict && !isNotFound(err)) throw err;
        }
      }
    }
  };
  walk(root);
  return found.sort(
    (a, b) =>
      compareStableText(a.startKey, b.startKey) ||
      compareStableText(a.name, b.name) ||
      compareStableText(a.relativePath, b.relativePath),
  );
}

export interface RolloutWindow {
  content: string;
  start: number;
  bytesRead: number;
}

export function readWindowBefore(path: string, end: number, maxBytes: number): RolloutWindow {
  const rawStart = Math.max(0, end - maxBytes);
  const length = end - rawStart;
  if (length <= 0) return { content: '', start: end, bytesRead: 0 };
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, rawStart);
    const slice = bytesRead === length ? buf : buf.subarray(0, bytesRead);
    if (rawStart === 0) return { content: slice.toString('utf8'), start: 0, bytesRead };
    const newline = slice.indexOf(0x0a);
    if (newline === -1) {
      return { content: '', start: rawStart, bytesRead };
    }
    const start = rawStart + newline + 1;
    return { content: slice.subarray(newline + 1).toString('utf8'), start, bytesRead };
  } finally {
    closeSync(fd);
  }
}

function encodeCursor(cursor: TranscriptCursorV1): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(value: string): TranscriptCursorV1 {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<TranscriptCursorV1>;
    if (
      parsed.v !== 1 ||
      typeof parsed.f !== 'string' ||
      parsed.f.length === 0 ||
      !Number.isSafeInteger(parsed.e) ||
      (parsed.e ?? -1) < 0 ||
      !Number.isSafeInteger(parsed.s) ||
      (parsed.s ?? -1) < 0 ||
      (parsed.d !== undefined && typeof parsed.d !== 'string')
    ) {
      throw new Error('cursor shape');
    }
    return parsed as TranscriptCursorV1;
  } catch {
    throw new TranscriptCursorError('invalid transcript cursor');
  }
}

export function cursorFileIndex(
  files: ReadonlyArray<Pick<RolloutFile, 'relativePath' | 'canonicalName'>>,
  cursor: Pick<TranscriptCursorV1, 'f'>,
): number {
  const exact = files.findIndex((file) => file.relativePath === cursor.f);
  if (exact >= 0) return exact;

  const cursorName = cursor.f.slice(cursor.f.lastIndexOf('/') + 1);
  const canonicalName = canonicalRolloutName(cursorName);
  const cursorDir = dirname(cursor.f);
  const rotated = files.findIndex(
    (file) => dirname(file.relativePath) === cursorDir && file.canonicalName === canonicalName,
  );
  if (rotated >= 0) return rotated;
  throw new TranscriptCursorError('transcript cursor rollout no longer exists');
}

function messageBoundaryHash(item: TranscriptItem | undefined): string | undefined {
  if (!item?.text || (item.kind !== 'user_message' && item.kind !== 'agent_message')) return undefined;
  return createHash('sha256').update(`${item.kind}\0${item.text}`).digest('base64url');
}

function stateBeforeFile(files: RolloutFile[], fileIndex: number, dedup?: string): TranscriptCursorV1 | null {
  if (fileIndex <= 0) return null;
  const previous = files[fileIndex - 1];
  return { v: 1, f: previous.relativePath, e: previous.size, s: 0, ...(dedup ? { d: dedup } : {}) };
}

export function readSessionTranscript(sessionDir: string, opts: { limit: number; cursor?: string }): SessionTranscript {
  const files = listRolloutFiles(sessionDir);
  const skipped: TranscriptSkipped = { encryptedReasoning: 0 };
  const readErrors: TranscriptReadError[] = [];
  const usedRelativePaths = new Set<string>();
  if (files.length === 0) {
    if (opts.cursor) throw new TranscriptCursorError('transcript cursor has no rollout history');
    return { items: [], skipped, readErrors, files: [], hasMore: false, nextCursor: null };
  }

  let state: TranscriptCursorV1 | null;
  let fileIndex: number;
  if (opts.cursor) {
    state = decodeCursor(opts.cursor);
    fileIndex = cursorFileIndex(files, state);
    const file = files[fileIndex];
    if (state.e > file.size) throw new TranscriptCursorError('transcript cursor is beyond the rollout end');
  } else {
    fileIndex = files.length - 1;
    const file = files[fileIndex];
    state = { v: 1, f: file.relativePath, e: file.size, s: 0 };
  }

  const newestFirstGroups: TranscriptItem[][] = [];
  let itemCount = 0;
  let remainingBudget = TRANSCRIPT_PAGE_READ_BUDGET_BYTES;

  while (state && itemCount < opts.limit && remainingBudget > 0) {
    const file = files[fileIndex];
    usedRelativePaths.add(file.relativePath);
    let window: RolloutWindow;
    try {
      window = readWindowBefore(file.path, state.e, remainingBudget);
    } catch (err) {
      readErrors.push({
        source: file.name,
        failure: productFailure('session_trace_read_failed', {}),
        message: err instanceof Error ? err.message : String(err),
      });
      const next = stateBeforeFile(files, fileIndex);
      if (!next) {
        state = null;
        break;
      }
      state = next;
      fileIndex -= 1;
      continue;
    }
    remainingBudget -= window.bytesRead;
    const parsed = parseRolloutJsonl(window.content, join(dirname(file.relativePath), file.canonicalName));
    skipped.encryptedReasoning += parsed.skipped.encryptedReasoning;
    readErrors.push(...parsed.readErrors);
    let available = parsed.items;
    if (state.d && messageBoundaryHash(available.at(-1)) === state.d) available = available.slice(0, -1);
    if (state.s > available.length) throw new TranscriptCursorError('transcript cursor item offset is stale');

    const endExclusive = available.length - state.s;
    const take = Math.min(opts.limit - itemCount, endExclusive);
    const startIndex = endExclusive - take;
    const selected = available.slice(startIndex, endExclusive);
    if (selected.length > 0) {
      newestFirstGroups.push(selected);
      itemCount += selected.length;
    }

    if (startIndex > 0) {
      state = { ...state, s: state.s + selected.length, d: undefined };
      continue;
    }

    const dedup = messageBoundaryHash(selected[0]);
    if (window.start > 0) {
      state = { v: 1, f: file.relativePath, e: window.start, s: 0, ...(dedup ? { d: dedup } : {}) };
      continue;
    }
    const next = stateBeforeFile(files, fileIndex, dedup);
    if (!next) {
      state = null;
      break;
    }
    state = next;
    fileIndex -= 1;
  }

  const items = newestFirstGroups.reverse().flat();
  const nextCursor = state ? encodeCursor(state) : null;
  return {
    items,
    skipped,
    readErrors,
    files: files.filter((file) => usedRelativePaths.has(file.relativePath)).map((file) => file.name),
    hasMore: nextCursor !== null,
    nextCursor,
  };
}
