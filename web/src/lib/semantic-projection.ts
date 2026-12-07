import { parseRuntimeTimestamp } from './format';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { renderDefaultMessage } from '../i18n';
export type SemanticMessageRenderer = (reference: MessageRef) => string;

export type SemanticPath = Array<string | number>;

export type SemanticValue =
  | { kind: 'empty'; text: string; explicit: boolean }
  | { kind: 'binary'; text: string; mimeType: string; bytes: number | null }
  | {
      kind:
        | 'text'
        | 'code'
        | 'identifier'
        | 'timestamp'
        | 'duration'
        | 'bytes'
        | 'number'
        | 'boolean'
        | 'redacted'
        | 'truncated';
      text: string;
      raw: string | number | boolean;
    }
  | { kind: 'list'; text: string; items: SemanticValue[]; parsedFromString?: boolean }
  | {
      kind: 'record';
      text: string;
      fields: Array<{ key: string; label: string; value: SemanticValue }>;
      parsedFromString?: boolean;
    };

export interface SemanticFormatOptions {
  m?: SemanticMessageRenderer;
  rawFieldNames?: boolean;
  path?: SemanticPath;
  locale?: string;
  timeZone?: string;
}

const FIELD_LABELS: Record<string, MessageRef> = {
  timestamp: message('semanticField.timestamp', {}),
  started_at: message('semanticField.started_at', {}),
  completed_at: message('semanticField.completed_at', {}),
  created_at: message('semanticField.created_at', {}),
  updated_at: message('semanticField.updated_at', {}),
  duration_ms: message('semanticField.duration_ms', {}),
  durationMs: message('semanticField.durationMs', {}),
  time_to_first_token_ms: message('semanticField.time_to_first_token_ms', {}),
  input_tokens: message('semanticField.input_tokens', {}),
  cached_input_tokens: message('semanticField.cached_input_tokens', {}),
  output_tokens: message('semanticField.output_tokens', {}),
  reasoning_output_tokens: message('semanticField.reasoning_output_tokens', {}),
  total_tokens: message('semanticField.total_tokens', {}),
  used_percent: message('semanticField.used_percent', {}),
  window_minutes: message('semanticField.window_minutes', {}),
  resets_at: message('semanticField.resets_at', {}),
  model_context_window: message('semanticField.model_context_window', {}),
  context_usage: message('semanticField.context_usage', {}),
  turn_id: message('semanticField.turn_id', {}),
  call_id: message('semanticField.call_id', {}),
  collaboration_mode_kind: message('semanticField.collaboration_mode_kind', {}),
  approval_policy: message('semanticField.approval_policy', {}),
  sandbox_policy: message('semanticField.sandbox_policy', {}),
  workspace_roots: message('semanticField.workspace_roots', {}),
  current_date: message('semanticField.current_date', {}),
  cwd: message('semanticField.cwd', {}),
  error: message('semanticField.error', {}),
  err: message('semanticField.err', {}),
  type: message('semanticField.type', {}),
  record_status: message('semanticField.record_status', {}),
  message: message('semanticField.message', {}),
  status: message('semanticField.status', {}),
  model: message('semanticField.model', {}),
  model_provider: message('semanticField.model_provider', {}),
  approvals_reviewer: message('semanticField.approvals_reviewer', {}),
  personality: message('semanticField.personality', {}),
  changed_files: message('semanticField.changed_files', {}),
  query: message('semanticField.query', {}),
  session_id: message('semanticField.session_id', {}),
  originator: message('semanticField.originator', {}),
  cli_version: message('semanticField.cli_version', {}),
  source: message('semanticField.source', {}),
  history_mode: message('semanticField.history_mode', {}),
  window_id: message('semanticField.window_id', {}),
  full: message('semanticField.full', {}),
  history_items: message('semanticField.history_items', {}),
  encrypted_content: message('semanticField.encrypted_content', {}),
  timezone: message('semanticField.timezone', {}),
  reasoning_effort: message('semanticField.reasoning_effort', {}),
  permission_profile: message('semanticField.permission_profile', {}),
  file_system: message('semanticField.file_system', {}),
  realtime_active: message('semanticField.realtime_active', {}),
  summary_mode: message('semanticField.summary_mode', {}),
  role: message('semanticField.role', {}),
  sessionId: message('semanticField.sessionId', {}),
  logicalChannelId: message('semanticField.logicalChannelId', {}),
  agentGroup: message('semanticField.agentGroup', {}),
  agentGroupId: message('semanticField.agentGroupId', {}),
  agentGroupName: message('semanticField.agentGroupName', {}),
  channelType: message('semanticField.channelType', {}),
  userId: message('semanticField.userId', {}),
  created: message('semanticField.created', {}),
  count: message('semanticField.count', {}),
  messages: message('semanticField.messages', {}),
  upToSeq: message('semanticField.upToSeq', {}),
  epoch: message('semanticField.epoch', {}),
  containerName: message('semanticField.containerName', {}),
  incarnationId: message('semanticField.incarnationId', {}),
  argsHead: message('semanticField.argsHead', {}),
  argsTail: message('semanticField.argsTail', {}),
  code: message('semanticField.code', {}),
  signal: message('semanticField.signal', {}),
  reason: message('semanticField.reason', {}),
  nextRun: message('semanticField.nextRun', {}),
  seriesId: message('semanticField.seriesId', {}),
  originalId: message('semanticField.originalId', {}),
  newId: message('semanticField.newId', {}),
  head: message('semanticField.head', {}),
  command: message('semanticField.command', {}),
  env: message('semanticField.env', {}),
  args: message('semanticField.args', {}),
  url: message('semanticField.url', {}),
  transport: message('semanticField.transport', {}),
  resolution_note: message('semanticField.resolution_note', {}),
  decision: message('semanticField.decision', {}),
  artifactKind: message('semanticField.artifactKind', {}),
  widgetId: message('semanticField.widgetId', {}),
  title: message('semanticField.title', {}),
  description: message('semanticField.description', {}),
  html: message('semanticField.html', {}),
  isStreaming: message('semanticField.isStreaming', {}),
  theme: message('semanticField.theme', {}),
  initialState: message('semanticField.initialState', {}),
  data: message('semanticField.data', {}),
  mimeType: message('semanticField.mimeType', {}),
};

const DURATION_KEY_RE =
  /(?:duration|elapsed|latency|retryafter|stalefor|threshold|age|ceiling|tolerance|delay|token).*ms$/i;
const TIMESTAMP_KEY_RE = /(?:^timestamp$|^time$|(?:At|_at)$)/;
const BYTE_KEY_RE = /(?:^bytes$|bytes$|size_bytes$)/i;
const TOKEN_KEY_RE = /(?:token|context_window)/i;
const IDENTIFIER_KEY_RE = /(?:^id$|(?:Id|_id)$|uuid$)/;
const CODE_KEY_RE = /(?:^sql$|^cmd$|^command$|^script$|^html$)/i;
const MEDIA_DATA_URL_RE = /data:((?:image|audio)\/[a-z0-9.+-]+)(?:;[^,;]+)*;base64,([a-z0-9+/_=-]+)/gi;

export function semanticFieldLabel(key: string, m: SemanticMessageRenderer = renderDefaultMessage): string {
  if (Object.hasOwn(FIELD_LABELS, key)) return m(FIELD_LABELS[key]);
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .replaceAll('-', ' ');
}

function lastKey(path: SemanticPath): string {
  const last = path[path.length - 1];
  return typeof last === 'string' ? last : '';
}

function parseJsonContainer(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function normalizeDiffContainers(value: unknown, depth = 0): unknown {
  if (depth > 8) return value;
  if (typeof value === 'string') {
    const parsed = parseJsonContainer(value);
    return parsed === undefined ? value : normalizeDiffContainers(parsed, depth + 1);
  }
  if (Array.isArray(value)) return value.map((item) => normalizeDiffContainers(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([field, fieldValue]) => [
        field,
        normalizeDiffContainers(fieldValue, depth + 1),
      ]),
    );
  }
  return value;
}

function formatTimestamp(value: string | number, options: SemanticFormatOptions): string | null {
  const date = parseRuntimeTimestamp(value);
  if (!date) return null;
  try {
    return new Intl.DateTimeFormat(options.locale ?? 'zh-CN', {
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: false,
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function formatDuration(ms: number, m: SemanticMessageRenderer): string {
  if (Math.abs(ms) < 1000) return m(message('semanticCopy.milliseconds', { value: String(ms) }));
  if (Math.abs(ms) < 60_000)
    return m(message('semanticCopy.seconds', { value: (ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1) }));
  if (Math.abs(ms) < 3_600_000)
    return m(message('semanticCopy.minutes', { value: (ms / 60_000).toFixed(ms % 60_000 === 0 ? 0 : 1) }));
  return m(message('semanticCopy.hours', { value: (ms / 3_600_000).toFixed(ms % 3_600_000 === 0 ? 0 : 2) }));
}

function formatBytes(bytes: number, locale: string): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.abs(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const signed = bytes < 0 ? -value : value;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: unit === 0 ? 0 : 1 }).format(signed)} ${units[unit]}`;
}

function decodedBase64Bytes(payload: string): number | null {
  const compact = payload.replace(/\s/g, '');
  if (!compact || !/^[a-z0-9+/_=-]+$/i.test(compact)) return null;
  const withoutPadding = compact.replace(/=+$/, '');
  if (withoutPadding.length % 4 === 1) return null;
  return Math.floor((withoutPadding.length * 6) / 8);
}

function binarySummary(mimeType: string, payload: string, locale: string, m: SemanticMessageRenderer): SemanticValue {
  const bytes = decodedBase64Bytes(payload);
  const size =
    bytes === null
      ? m(message('semanticCopy.sizeUnknown', {}))
      : m(message('semanticCopy.size', { value: new Intl.NumberFormat(locale).format(bytes) }));
  return {
    kind: 'binary',
    text: m(message('semanticCopy.binary', { mime: mimeType, size })),
    mimeType,
    bytes,
  };
}

function wholeMediaDataUrl(value: string, locale: string, m: SemanticMessageRenderer): SemanticValue | null {
  const match = /^data:((?:image|audio)\/[a-z0-9.+-]+)(?:;[^,;]+)*;base64,([a-z0-9+/_=-]+)$/i.exec(value.trim());
  return match ? binarySummary(match[1].toLowerCase(), match[2], locale, m) : null;
}

function hideEmbeddedMediaDataUrls(value: string, locale: string, m: SemanticMessageRenderer): string {
  MEDIA_DATA_URL_RE.lastIndex = 0;
  return value.replace(MEDIA_DATA_URL_RE, (_match, mimeType: string, payload: string) => {
    return `[${binarySummary(mimeType.toLowerCase(), payload, locale, m).text}]`;
  });
}

function mediaBlockMimeType(record: Record<string, unknown>): string | null {
  if (record.type !== 'image' && record.type !== 'audio') return null;
  if (typeof record.data !== 'string' || typeof record.mimeType !== 'string') return null;
  return record.mimeType;
}

export function projectSemanticValue(value: unknown, options: SemanticFormatOptions = {}): SemanticValue {
  const m = options.m ?? renderDefaultMessage;
  const path = options.path ?? [];
  const key = options.rawFieldNames ? '' : lastKey(path);
  const locale = options.locale ?? 'zh-CN';

  if (value === undefined) return { kind: 'empty', text: m(message('semanticCopy.notProvided', {})), explicit: false };
  if (value === null) return { kind: 'empty', text: m(message('semanticCopy.null', {})), explicit: true };

  if (typeof value === 'string') {
    if (value === '[redacted]') return { kind: 'redacted', text: m(message('semanticCopy.redacted', {})), raw: value };
    if (value === '[depth-capped]')
      return { kind: 'truncated', text: m(message('semanticCopy.depthCapped', {})), raw: value };
    if (value.endsWith('…[truncated]')) {
      const recordedPrefix = hideEmbeddedMediaDataUrls(value.slice(0, -'…[truncated]'.length), locale, m);
      return { kind: 'truncated', text: m(message('semanticCopy.truncated', { prefix: recordedPrefix })), raw: value };
    }

    const mediaDataUrl = wholeMediaDataUrl(value, locale, m);
    if (mediaDataUrl) return mediaDataUrl;

    if (TIMESTAMP_KEY_RE.test(key)) {
      const formatted = formatTimestamp(value, options);
      if (formatted) return { kind: 'timestamp', text: formatted, raw: value };
    }
    if (CODE_KEY_RE.test(key)) {
      const visibleCode = hideEmbeddedMediaDataUrls(value, locale, m);
      return {
        kind: 'code',
        text: key.toLowerCase() === 'html' ? visibleCode.replace(/></g, '>\n<') : visibleCode,
        raw: value,
      };
    }
    if (IDENTIFIER_KEY_RE.test(key)) return { kind: 'identifier', text: value, raw: value };

    const parsed = parseJsonContainer(value);
    if (parsed !== undefined) {
      const projected = projectSemanticValue(parsed, options);
      return { ...projected, parsedFromString: true } as SemanticValue;
    }
    return { kind: 'text', text: hideEmbeddedMediaDataUrls(value, locale, m), raw: value };
  }

  if (typeof value === 'number') {
    if (TIMESTAMP_KEY_RE.test(key)) {
      const formatted = formatTimestamp(value, options);
      if (formatted) return { kind: 'timestamp', text: formatted, raw: value };
    }
    if (DURATION_KEY_RE.test(key)) return { kind: 'duration', text: formatDuration(value, m), raw: value };
    if (BYTE_KEY_RE.test(key)) return { kind: 'bytes', text: formatBytes(value, locale), raw: value };
    if (TOKEN_KEY_RE.test(key)) {
      return {
        kind: 'number',
        text: m(message('semanticCopy.tokens', { n: value })),
        raw: value,
      };
    }
    return { kind: 'number', text: new Intl.NumberFormat(locale).format(value), raw: value };
  }

  if (typeof value === 'boolean') {
    if (key === 'isStreaming') {
      return {
        kind: 'boolean',
        text: value ? m(message('semanticCopy.writing', {})) : m(message('semanticCopy.finished', {})),
        raw: value,
      };
    }
    return {
      kind: 'boolean',
      text: value ? m(message('semanticCopy.yes', {})) : m(message('semanticCopy.no', {})),
      raw: value,
    };
  }

  if (Array.isArray(value)) {
    return {
      kind: 'list',
      text: m(message('semanticCopy.items', { n: value.length })),
      items: value.map((item, index) => projectSemanticValue(item, { ...options, path: [...path, index] })),
    };
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record._redactError === true) {
      return {
        kind: 'redacted',
        text: m(message('semanticCopy.redactionFailed', {})),
        raw: true,
      };
    }
    if (record._truncated === true && typeof record.head === 'string') {
      return {
        kind: 'record',
        text: m(message('semanticCopy.parametersTruncated', {})),
        fields: [
          {
            key: '_truncated',
            label: m(message('semanticCopy.recordingStatus', {})),
            value: {
              kind: 'truncated',
              text: m(message('semanticCopy.truncationExplanation', {})),
              raw: true,
            },
          },
          {
            key: 'head',
            label: m(message('semanticCopy.retainedContent', {})),
            value: { kind: 'code', text: record.head, raw: record.head },
          },
        ],
      };
    }
    const mediaMimeType = mediaBlockMimeType(record);
    const fields = Object.entries(record).map(([field, fieldValue]) => {
      const projectedValue =
        field === 'data' && mediaMimeType && typeof fieldValue === 'string'
          ? binarySummary(mediaMimeType, fieldValue, locale, m)
          : projectSemanticValue(fieldValue, { ...options, path: [...path, field] });
      return {
        key: field,
        label: options.rawFieldNames ? field : semanticFieldLabel(field, m),
        value: projectedValue,
      };
    });
    return { kind: 'record', text: m(message('semanticCopy.fields', { n: fields.length })), fields };
  }

  return { kind: 'text', text: String(value), raw: String(value) };
}

export type DiffOperation = 'add' | 'remove' | 'replace' | 'move';

export interface ArrayItemIdentity {
  field: string;
  value: string | number;
}

export interface SemanticDiffEntry {
  op: DiffOperation;
  path: SemanticPath;
  before?: SemanticValue;
  after?: SemanticValue;
  fromIndex?: number;
  toIndex?: number;
  identity?: ArrayItemIdentity;
}

export interface SemanticDiffOptions extends Omit<SemanticFormatOptions, 'path'> {
  identityKeys?: string[];
  positionalArrayPaths?: SemanticPath[];
}

const DEFAULT_IDENTITY_KEYS = ['id', 'key', 'name', 'path', 'ref', 'source_ref'];

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key]))
    );
  }
  return false;
}

function identityOf(value: unknown, identityKeys: string[]): ArrayItemIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const field of identityKeys) {
    const candidate = record[field];
    if (typeof candidate === 'string' || typeof candidate === 'number') return { field, value: candidate };
  }
  return null;
}

function primitiveKey(value: unknown): string | null {
  if (value === null) return 'null';
  if (typeof value === 'string') return `string:${value}`;
  if (typeof value === 'number') return `number:${Object.is(value, -0) ? '-0' : String(value)}`;
  if (typeof value === 'boolean') return `boolean:${value}`;
  return null;
}

interface ArrayDescriptor {
  index: number;
  token: string;
  identity: ArrayItemIdentity | null;
  value: unknown;
}

function describeArray(values: unknown[], identityKeys: string[]): ArrayDescriptor[] {
  const occurrences = new Map<string, number>();
  return values.map((value, index) => {
    const identity = identityOf(value, identityKeys);
    const base = identity
      ? `identity:${identity.field}:${typeof identity.value}:${identity.value}`
      : (primitiveKey(value) ?? `position:${index}`);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return { index, token: `${base}#${occurrence}`, identity, value };
  });
}

function longestCommonSubsequence(left: string[], right: string[]): Set<string> {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const table = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      table[i][j] = left[i - 1] === right[j - 1] ? table[i - 1][j - 1] + 1 : Math.max(table[i - 1][j], table[i][j - 1]);
    }
  }
  const kept = new Set<string>();
  let i = left.length;
  let j = right.length;
  while (i > 0 && j > 0) {
    if (left[i - 1] === right[j - 1]) {
      kept.add(left[i - 1]);
      i -= 1;
      j -= 1;
    } else if (table[i - 1][j] >= table[i][j - 1]) {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return kept;
}

function samePath(left: SemanticPath, right: SemanticPath): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function diffAt(
  before: unknown,
  after: unknown,
  path: SemanticPath,
  options: SemanticDiffOptions,
  inheritedIdentity?: ArrayItemIdentity,
): SemanticDiffEntry[] {
  if (deepEqual(before, after)) return [];
  const format = (value: unknown) => projectSemanticValue(value, { ...options, path });

  if (Array.isArray(before) && Array.isArray(after)) {
    const positional = options.positionalArrayPaths?.some((candidate) => samePath(candidate, path)) ?? false;
    if (positional) {
      const changes: SemanticDiffEntry[] = [];
      const length = Math.max(before.length, after.length);
      for (let index = 0; index < length; index += 1) {
        if (index >= before.length) {
          changes.push({
            op: 'add',
            path: [...path, index],
            after: projectSemanticValue(after[index], { ...options, path: [...path, index] }),
          });
        } else if (index >= after.length) {
          changes.push({
            op: 'remove',
            path: [...path, index],
            before: projectSemanticValue(before[index], { ...options, path: [...path, index] }),
          });
        } else {
          changes.push(...diffAt(before[index], after[index], [...path, index], options, inheritedIdentity));
        }
      }
      return changes;
    }

    const identityKeys = options.identityKeys ?? DEFAULT_IDENTITY_KEYS;
    const oldItems = describeArray(before, identityKeys);
    const newItems = describeArray(after, identityKeys);
    const oldByToken = new Map(oldItems.map((item) => [item.token, item]));
    const newByToken = new Map(newItems.map((item) => [item.token, item]));
    const sharedOldOrder = oldItems.filter((item) => newByToken.has(item.token)).map((item) => item.token);
    const sharedNewOrder = newItems.filter((item) => oldByToken.has(item.token)).map((item) => item.token);
    const stableOrder = longestCommonSubsequence(sharedOldOrder, sharedNewOrder);
    const changes: SemanticDiffEntry[] = [];

    for (const oldItem of oldItems) {
      if (!newByToken.has(oldItem.token)) {
        const identity = oldItem.identity ?? inheritedIdentity;
        changes.push({
          op: 'remove',
          path: [...path, oldItem.index],
          before: projectSemanticValue(oldItem.value, { ...options, path: [...path, oldItem.index] }),
          ...(identity ? { identity } : {}),
        });
      }
    }
    for (const newItem of newItems) {
      const oldItem = oldByToken.get(newItem.token);
      if (!oldItem) {
        const identity = newItem.identity ?? inheritedIdentity;
        changes.push({
          op: 'add',
          path: [...path, newItem.index],
          after: projectSemanticValue(newItem.value, { ...options, path: [...path, newItem.index] }),
          ...(identity ? { identity } : {}),
        });
        continue;
      }
      if (!stableOrder.has(newItem.token) && oldItem.index !== newItem.index) {
        const identity = newItem.identity ?? inheritedIdentity;
        changes.push({
          op: 'move',
          path: [...path, newItem.index],
          before: projectSemanticValue(oldItem.value, { ...options, path: [...path, oldItem.index] }),
          after: projectSemanticValue(newItem.value, { ...options, path: [...path, newItem.index] }),
          fromIndex: oldItem.index,
          toIndex: newItem.index,
          ...(identity ? { identity } : {}),
        });
      }
      changes.push(
        ...diffAt(
          oldItem.value,
          newItem.value,
          [...path, newItem.index],
          options,
          newItem.identity ?? inheritedIdentity,
        ),
      );
    }
    return changes;
  }

  if (
    before !== null &&
    after !== null &&
    typeof before === 'object' &&
    typeof after === 'object' &&
    !Array.isArray(before) &&
    !Array.isArray(after)
  ) {
    const beforeRecord = before as Record<string, unknown>;
    const afterRecord = after as Record<string, unknown>;
    const keys = [
      ...Object.keys(beforeRecord),
      ...Object.keys(afterRecord).filter((key) => !Object.hasOwn(beforeRecord, key)),
    ];
    const changes: SemanticDiffEntry[] = [];
    for (const key of keys) {
      const childPath = [...path, key];
      const hasBefore = Object.hasOwn(beforeRecord, key);
      const hasAfter = Object.hasOwn(afterRecord, key);
      if (!hasBefore) {
        changes.push({
          op: 'add',
          path: childPath,
          after: projectSemanticValue(afterRecord[key], { ...options, path: childPath }),
          ...(inheritedIdentity ? { identity: inheritedIdentity } : {}),
        });
      } else if (!hasAfter) {
        changes.push({
          op: 'remove',
          path: childPath,
          before: projectSemanticValue(beforeRecord[key], { ...options, path: childPath }),
          ...(inheritedIdentity ? { identity: inheritedIdentity } : {}),
        });
      } else {
        changes.push(...diffAt(beforeRecord[key], afterRecord[key], childPath, options, inheritedIdentity));
      }
    }
    return changes;
  }

  return [
    {
      op: 'replace',
      path,
      before: format(before),
      after: format(after),
      ...(inheritedIdentity ? { identity: inheritedIdentity } : {}),
    },
  ];
}

export function diffSemanticValues(
  before: unknown,
  after: unknown,
  options: SemanticDiffOptions = {},
): SemanticDiffEntry[] {
  return diffAt(normalizeDiffContainers(before), normalizeDiffContainers(after), [], options);
}
