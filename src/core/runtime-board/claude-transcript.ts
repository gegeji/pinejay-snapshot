import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { productFailure } from '../../shared/i18n/product-errors.js';
import { adaptSessionRecord } from './session-record-adapters.js';
import {
  environmentRecord,
  isNotFound,
  messageEnvelopes,
  parseJsonish,
  type ParsedTranscript,
  type TranscriptItem,
  type TranscriptReadError,
  type TranscriptSkipped,
} from './transcript.js';

export const CLAUDE_AGENT_PROJECT_DIR = '-workspace-agent';

const BOOKKEEPING_TYPES = new Set(['last-prompt', 'ai-title', 'atis-latch', 'mode', 'cost-state', 'summary']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_FILE_RE = /^([0-9a-fA-F-]{36})\.jsonl(?:\.rotated-(\d+))?$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  return record && typeof record[key] === 'string' ? (record[key] as string) : null;
}

function numberField(record: Record<string, unknown> | null, key: string): number | null {
  return record && typeof record[key] === 'number' && Number.isFinite(record[key]) ? (record[key] as number) : null;
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    const record = asRecord(block);
    return record?.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
  });
}

function normalizedUsage(usage: Record<string, unknown>): Record<string, unknown> {
  const input = numberField(usage, 'input_tokens') ?? 0;
  const cacheRead = numberField(usage, 'cache_read_input_tokens') ?? 0;
  const cacheWrite = numberField(usage, 'cache_creation_input_tokens') ?? 0;
  const output = numberField(usage, 'output_tokens') ?? 0;
  const totalInput = input + cacheRead + cacheWrite;
  return {
    input_tokens: totalInput,
    cached_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    uncached_input_tokens: input,
    output_tokens: output,
    total_tokens: totalInput + output,
  };
}

function withoutToolUseResult(obj: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(obj, 'toolUseResult')) return obj;
  const { toolUseResult: _dropped, ...rest } = obj;
  return rest;
}

export function parseClaudeJsonl(content: string, source = 'claude'): ParsedTranscript {
  return parseClaudeContent(content, source, null);
}

export function parseClaudeJsonlWithOffsets(
  content: string,
  source = 'claude',
): ParsedTranscript & { offsets: number[] } {
  const offsets: number[] = [];
  return { ...parseClaudeContent(content, source, offsets), offsets };
}

function parseClaudeContent(content: string, source: string, offsets: number[] | null): ParsedTranscript {
  const items: TranscriptItem[] = [];
  const skipped: TranscriptSkipped = { encryptedReasoning: 0 };
  const readErrors: TranscriptReadError[] = [];
  const openCalls = new Map<string, TranscriptItem>();
  const promptByUuid = new Map<string, string | null>();
  const parentByUuid = new Map<string, string | null>();
  const usageSeen = new Set<string>();
  let nextLineOffset = 0;

  const promptOf = (uuid: string | null, own: string | null): string | null => {
    if (own) return own;
    let cursor = uuid;
    for (let hops = 0; cursor && hops < 10_000; hops += 1) {
      const known = promptByUuid.get(cursor);
      if (known) return known;
      cursor = parentByUuid.get(cursor) ?? null;
    }
    return null;
  };

  for (const rawLine of content.split('\n')) {
    const lineOffset = nextLineOffset;
    if (offsets) nextLineOffset += Buffer.byteLength(rawLine, 'utf8') + 1;
    const lineText = rawLine.trim();
    if (lineText === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lineText);
    } catch (err) {
      readErrors.push({
        source,
        failure: productFailure('session_claude_trace_unreadable', {}),
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const original = asRecord(parsed);
    if (!original) {
      readErrors.push({
        source,
        failure: productFailure('session_claude_trace_unreadable', {}),
        message: 'record is not an object',
      });
      continue;
    }
    // A tool result's `toolUseResult` repeats the tool_result block (an Edit
    // carries the whole original file); it is dropped before anything keeps
    // the record, the forensic `raw` line included.
    const obj = withoutToolUseResult(original);
    const raw = obj === original ? lineText : JSON.stringify(obj);
    const type = typeof obj.type === 'string' ? obj.type : 'unknown';
    const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : null;
    const uuid = stringField(obj, 'uuid');
    const parentUuid = stringField(obj, 'parentUuid');
    if (uuid) {
      parentByUuid.set(uuid, parentUuid);
      promptByUuid.set(uuid, stringField(obj, 'promptId'));
    }
    const providerTurnId = promptOf(uuid ?? parentUuid, stringField(obj, 'promptId'));
    const recordKey = uuid ?? createHash('sha256').update(lineText).digest('hex');
    let emitted = 0;
    const emit = (item: TranscriptItem, id?: string): void => {
      item.source = source;
      item.providerTurnId = providerTurnId;
      item.id = `${source}:${id ?? `${recordKey}:${emitted}`}`;
      emitted += 1;
      items.push(item);
      offsets?.push(lineOffset);
    };
    const unknown = (recordType: string, data: Record<string, unknown> = obj): void => {
      const adapted = adaptSessionRecord('claude', recordType, data);
      emit({ kind: 'other', timestamp, raw, semantic: adapted ?? { type: 'unknown', recordType, data } });
    };

    if (BOOKKEEPING_TYPES.has(type) || type === 'attachment' || type === 'queue-operation') continue;

    if (type === 'system') {
      const subtype = stringField(obj, 'subtype');
      if (subtype === 'compact_boundary') {
        emit({
          kind: 'other',
          timestamp,
          raw,
          semantic: { type: 'context_compacted', data: asRecord(obj.compactMetadata) ?? obj },
        });
      } else {
        unknown(`system${subtype ? `.${subtype}` : ''}`);
      }
      continue;
    }

    const message = asRecord(obj.message);
    if (type === 'user' && message) {
      const blocks = Array.isArray(message.content) ? message.content : null;
      const text = textBlocks(message.content).join('\n\n');
      if (obj.isCompactSummary === true) {
        emit({
          kind: 'other',
          timestamp,
          raw,
          semantic: {
            type: 'compaction_snapshot',
            message: text || null,
            replacementHistory: [],
            windowId: null,
            hasEncryptedContent: false,
            data: obj,
          },
        });
        continue;
      }
      if (text) {
        const environment = environmentRecord('user', text);
        const envelopes = environment ? [] : messageEnvelopes('user', text);
        if (environment) emit({ kind: 'other', timestamp, raw, semantic: environment });
        else if (envelopes.length > 0) {
          for (const envelope of envelopes) {
            emit({ kind: 'user_message', timestamp, text: envelope.text, semantic: envelope.semantic });
          }
        } else if (obj.isMeta === true) {
          unknown('user.meta');
        } else {
          emit({ kind: 'user_message', timestamp, text });
        }
      }
      for (const block of blocks ?? []) {
        const record = asRecord(block);
        if (!record || record.type === 'text') continue;
        if (record.type !== 'tool_result') {
          unknown(`user.${String(record.type)}`, record);
          continue;
        }
        const callId = stringField(record, 'tool_use_id');
        const call = callId ? openCalls.get(callId) : undefined;
        const resultText = textBlocks(record.content);
        const output =
          typeof record.content === 'string'
            ? record.content
            : resultText.length > 0
              ? resultText.join('\n\n')
              : record.content === undefined
                ? ''
                : JSON.stringify(record.content);
        const status = record.is_error === true ? 'failure' : 'success';
        if (call?.tool) {
          const started = call.timestamp ? Date.parse(call.timestamp) : Number.NaN;
          const ended = timestamp ? Date.parse(timestamp) : Number.NaN;
          call.tool.output = output;
          const outputValue = parseJsonish(output);
          call.tool.outputValue = outputValue !== undefined ? outputValue : record.content;
          call.tool.status = status;
          call.tool.durationMs = Number.isFinite(started) && Number.isFinite(ended) ? ended - started : null;
        } else {
          unknown('user.tool_result', record);
        }
      }
      if (!text && !blocks) unknown('user');
      continue;
    }

    if (type === 'assistant' && message) {
      if (obj.isApiErrorMessage === true) {
        unknown('assistant.api_error');
        continue;
      }
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        const record = asRecord(block);
        if (!record) continue;
        if (record.type === 'text' && typeof record.text === 'string') {
          if (record.text.trim()) emit({ kind: 'agent_message', timestamp, text: record.text });
          continue;
        }
        if (record.type === 'thinking') {
          const thinking = typeof record.thinking === 'string' ? record.thinking.trim() : '';
          if (thinking)
            emit({ kind: 'other', timestamp, raw, semantic: { type: 'reasoning_summary', text: thinking } });
          else skipped.encryptedReasoning += 1;
          continue;
        }
        if (record.type === 'redacted_thinking') {
          skipped.encryptedReasoning += 1;
          continue;
        }
        if (record.type === 'tool_use') {
          const callId = stringField(record, 'id');
          const input = record.input ?? {};
          const item: TranscriptItem = {
            kind: 'tool_call',
            timestamp,
            tool: {
              name: stringField(record, 'name') ?? 'tool',
              callId,
              arguments: typeof input === 'string' ? input : JSON.stringify(input),
              argumentsValue: parseJsonish(input) ?? input,
              output: null,
            },
          };
          if (callId && openCalls.has(callId)) continue;
          emit(item, callId ? `tool:${callId}` : undefined);
          if (callId) openCalls.set(callId, item);
          continue;
        }
        unknown(`assistant.${String(record.type)}`, record);
      }
      // Claude Code writes one record per content block of a response, each
      // repeating the response's usage: keep it once per request.
      const usage = asRecord(message.usage);
      const requestId = stringField(obj, 'requestId') ?? stringField(message, 'id');
      if (usage && (!requestId || !usageSeen.has(requestId))) {
        if (requestId) usageSeen.add(requestId);
        emit(
          {
            kind: 'other',
            timestamp,
            semantic: {
              type: 'token_usage',
              requestId,
              lastUsage: normalizedUsage(usage),
              totalUsage: null,
              modelContextWindow: null,
              rateLimits: null,
              data: { model: message.model ?? null, usage },
            },
          },
          requestId ? `request:${requestId}` : undefined,
        );
      }
      continue;
    }

    unknown(type);
  }
  return { items, skipped, readErrors };
}

export interface ClaudeTranscriptFile {
  path: string;
  name: string;
  relativePath: string;
  canonicalPath: string;
  projectDir: string;
  uuid: string;
  size: number;
  mtimeMs: number;
}

export function listClaudeTranscriptFiles(
  claudeHome: string,
  options: { strict?: boolean } = {},
): ClaudeTranscriptFile[] {
  const strict = options.strict === true;
  const root = join(claudeHome, 'projects');
  const found: ClaudeTranscriptFile[] = [];
  let dirs;
  try {
    dirs = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (strict && !isNotFound(err)) throw err;
    return [];
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name.startsWith('.') || dir.name.includes('/')) continue;
    let entries;
    try {
      entries = readdirSync(join(root, dir.name), { withFileTypes: true });
    } catch (err) {
      if (strict && !isNotFound(err)) throw err;
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = CLAUDE_FILE_RE.exec(entry.name);
      if (!match || !UUID_RE.test(match[1])) continue;
      const path = join(root, dir.name, entry.name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile()) continue;
        found.push({
          path,
          name: entry.name,
          relativePath: `${dir.name}/${entry.name}`,
          canonicalPath: `${dir.name}/${match[1]}.jsonl`,
          projectDir: dir.name,
          uuid: match[1].toLowerCase(),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch (err) {
        if (strict && !isNotFound(err)) throw err;
      }
    }
  }
  return found.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.relativePath < b.relativePath ? -1 : 1));
}

export function claudeTranscriptClaims(outboundPath: string, options: { strict?: boolean } = {}): Set<string> {
  const strict = options.strict === true;
  const claims = new Set<string>();
  let db: Database.Database | null = null;
  try {
    if (strict) statSync(outboundPath);
    db = new Database(outboundPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT key, value FROM session_state
          WHERE key = 'continuation:claude'
             OR key LIKE 'saved-continuation:claude:%'
             OR key LIKE 'transcript-history:claude:%'`,
      )
      .all() as Array<{ key: string; value: string }>;
    for (const row of rows) {
      const id = row.key === 'continuation:claude' ? row.value : row.key.slice(row.key.indexOf(':claude:') + 8);
      if (UUID_RE.test(id)) claims.add(id.toLowerCase());
    }
  } catch (err) {
    const absent = isNotFound(err) || /no such table/i.test(err instanceof Error ? err.message : '');
    if (strict && !absent) throw err;
  } finally {
    db?.close();
  }
  return claims;
}

export function claudeFileStartMs(path: string): number | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const length = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, length).toString('utf8').split('\n')) {
      try {
        const timestamp = asRecord(JSON.parse(line))?.timestamp;
        const ms = typeof timestamp === 'string' ? Date.parse(timestamp) : Number.NaN;
        if (Number.isFinite(ms)) return ms;
      } catch {}
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export interface ClaudeAttribution {
  files: ClaudeTranscriptFile[];
  missing: number;
  singleSession: boolean;
}

export function attributeClaudeFiles(
  all: readonly ClaudeTranscriptFile[],
  claims: ReadonlySet<string>,
  groupSessionCount: number,
): ClaudeAttribution {
  const singleSession = groupSessionCount <= 1;
  const files = all.filter(
    (file) => claims.has(file.uuid) || (singleSession && file.projectDir === CLAUDE_AGENT_PROJECT_DIR),
  );
  const present = new Set(all.map((file) => file.uuid));
  let missing = 0;
  for (const id of claims) if (!present.has(id)) missing += 1;
  return { files, missing, singleSession };
}

export function unattributedClaudeFiles(
  all: readonly ClaudeTranscriptFile[],
  groupClaims: ReadonlySet<string>,
  fromMs: number,
  toMs: number,
): ClaudeTranscriptFile[] {
  return all.filter((file) => {
    if (file.projectDir !== CLAUDE_AGENT_PROJECT_DIR || groupClaims.has(file.uuid)) return false;
    if (file.mtimeMs < fromMs) return false;
    const start = claudeFileStartMs(file.path);
    return start === null || start <= toMs;
  });
}
