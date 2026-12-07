import {
  projectSemanticValue,
  semanticFieldLabel,
  type SemanticValue,
  type SemanticFormatOptions,
  type SemanticMessageRenderer,
} from './semantic-projection';

import { message as messageRef, type MessageRef } from '../../../src/shared/i18n/messages';
import { renderDefaultMessage } from '../i18n';

export interface HostLogField {
  key: string;
  label: string;
  value: SemanticValue;
}

export interface HostLogProjection {
  time: string | null;
  level: 'error' | 'warn' | 'info' | 'debug';
  headline: string;
  fields: HostLogField[];
  raw: string;
}

const ANSI = /\u001b\[[0-9;]*m/g;

const HEADLINE_COPY: Record<string, MessageRef> = {
  'Message routed via logical channel': messageRef('semanticCopy.logRouted', {}),
  'Spawning container': messageRef('semanticCopy.logSpawning', {}),
  'Container exited': messageRef('semanticCopy.logExited', {}),
  'Waking container for due messages': messageRef('semanticCopy.logWaking', {}),
  'Inserted next recurrence': messageRef('semanticCopy.logRecurrence', {}),
  'Killing container': messageRef('semanticCopy.logKilling', {}),
  'Cleared orphan processing claims': messageRef('semanticCopy.logOrphans', {}),
  'nmem-export: pushed': messageRef('semanticCopy.logSynced', {}),
  'nmem-export: push failed (will retry)': messageRef('semanticCopy.logSyncFailed', {}),
};

function parseFieldValue(source: string, m: SemanticMessageRenderer): unknown {
  if (source === 'undefined') return undefined;
  if (source === 'null') return null;
  if (source === 'true') return true;
  if (source === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(source)) return Number(source);
  try {
    return JSON.parse(source);
  } catch {
    if (source.startsWith('{')) {
      const fields: Record<string, unknown> = {};
      const complete = source.endsWith('}');
      const inner = source.slice(1, complete ? -1 : undefined);
      const pairPattern =
        /(?:^|,\s*)\s*([A-Za-z_][\w.-]*):\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?|true|false|null)/g;
      for (const match of inner.matchAll(pairPattern)) {
        const raw = match[2];
        fields[match[1]] = raw.startsWith("'")
          ? raw.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, '\\')
          : parseFieldValue(raw, m);
      }
      if (!complete) fields.record_status = m(messageRef('semanticCopy.logIncomplete', {}));
      if (Object.keys(fields).length) return fields;
    }
    return source;
  }
}

function scanFields(source: string): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  let cursor = 0;
  while (cursor < source.length) {
    while (/\s/.test(source[cursor] ?? '')) cursor += 1;
    const keyStart = cursor;
    while (/[\w.-]/.test(source[cursor] ?? '')) cursor += 1;
    if (cursor === keyStart || source[cursor] !== '=') break;
    const key = source.slice(keyStart, cursor);
    cursor += 1;
    const valueStart = cursor;
    const opening = source[cursor];
    if (opening === '"') {
      cursor += 1;
      let escaped = false;
      while (cursor < source.length) {
        const char = source[cursor++];
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') break;
      }
    } else if (opening === '[' || opening === '{') {
      const stack = [opening];
      let quote: string | null = null;
      let escaped = false;
      cursor += 1;
      while (cursor < source.length && stack.length) {
        const char = source[cursor++];
        if (quote) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === quote) quote = null;
          continue;
        }
        if (char === '"' || char === "'") quote = char;
        else if (char === '[' || char === '{') stack.push(char);
        else if ((char === ']' && stack.at(-1) === '[') || (char === '}' && stack.at(-1) === '{')) stack.pop();
      }
    } else {
      while (cursor < source.length) {
        if (/\s/.test(source[cursor]) && /^[A-Za-z_][\w.-]*=/.test(source.slice(cursor).trimStart())) break;
        cursor += 1;
      }
    }
    result.push([key, source.slice(valueStart, cursor).trim()]);
  }
  return result;
}

export function projectHostLogLine(raw: string, options: SemanticFormatOptions = {}): HostLogProjection {
  const m = options.m ?? renderDefaultMessage;
  const clean = raw.replace(ANSI, '').trim();
  const prefix = clean.match(/^\[([^\]]+)]\s+(ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\s+/i);
  const body = prefix ? clean.slice(prefix[0].length) : clean;
  const firstField = body.search(/(?:^|\s)[A-Za-z_][\w.-]*=/);
  const message = (firstField >= 0 ? body.slice(0, firstField) : body).trim();
  const fieldSource = firstField >= 0 ? body.slice(firstField).trim() : '';
  const fields: HostLogField[] = [];
  for (const [key, source] of scanFields(fieldSource)) {
    const parsed = parseFieldValue(source, m);
    fields.push({
      key,
      label: semanticFieldLabel(key, m),
      value: projectSemanticValue(parsed, { ...options, path: [key] }),
    });
  }
  const rawLevel = prefix?.[2]?.toLowerCase();
  const level =
    rawLevel === 'fatal' || rawLevel === 'error'
      ? 'error'
      : rawLevel === 'warn'
        ? 'warn'
        : rawLevel === 'debug' || rawLevel === 'trace'
          ? 'debug'
          : 'info';
  return {
    time: prefix?.[1] ?? null,
    level,
    headline: Object.hasOwn(HEADLINE_COPY, message)
      ? m(HEADLINE_COPY[message])
      : message || m(messageRef('semanticCopy.logRecord', {})),
    fields,
    raw: clean,
  };
}
