export type ToolCallStatus = 'success' | 'failure' | 'unknown';

export interface ToolCallInput {
  name: string;
  arguments: unknown;
  result: unknown;
  status: ToolCallStatus;
  durationMs: number | null;
  mcp?: { server: string | null; tool: string | null } | null;
}

export interface CommandView {
  kind: 'command';
  command: string;
  exitCode: number | null;
  output: string;
  durationMs: number | null;
}

export interface ScriptSubcall {
  tool: string | null;
  isCommand: boolean;
  object: string;
  status: ToolCallStatus;
  exitCode: number | null;
  text: string;
  durationMs: number | null;
}

export interface ScriptView {
  kind: 'script';
  source: string;
  settled: boolean;
  subcalls: ScriptSubcall[];
  output: string | null;
  failures: number;
}

export interface PatchLine {
  type: 'add' | 'del' | 'ctx' | 'hunk';
  text: string;
}

export interface PatchFile {
  path: string;
  op: 'add' | 'update' | 'delete';
  moveTo: string | null;
  lines: PatchLine[];
  added: number;
  removed: number;
}

export interface PatchView {
  kind: 'patch';
  files: PatchFile[];
  output: string | null;
  applied: boolean | null;
}

export interface McpView {
  kind: 'mcp';
  server: string | null;
  tool: string;
  arguments: unknown;
  result: string | null;
}

export interface UnknownView {
  kind: 'unknown';
  name: string;
  arguments: unknown;
  result: unknown;
}

export type ToolView = CommandView | ScriptView | PatchView | McpView | UnknownView;

const COMMAND_TOOLS = new Set([
  'exec_command',
  'shell',
  'shell_command',
  'local_shell',
  'container.exec',
  'command',
  'Bash',
]);
const SCRIPT_TOOLS = new Set(['exec', 'js', 'code_mode', 'exec_js']);
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', '/bin/bash', '/bin/sh', '/bin/zsh']);
const ENVELOPE_LINE =
  /^(?:Chunk ID:.*|Wall time:.*|Wall time \d.*|Process exited with code -?\d+|Process running with session ID \d+|Original token count:.*|Total output lines:.*|Exit code:.*|Script completed|Script failed|Output:)$/;
const PROTOCOL_FIELDS = new Set([
  'chunk_id',
  'wall_time_seconds',
  'original_token_count',
  'session_id',
  'yield_time_ms',
  'max_output_tokens',
]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function prettyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function isTextBlock(value: unknown): value is Record<string, unknown> {
  const item = record(value);
  return Boolean(
    item &&
    (item.type === 'input_text' || item.type === 'output_text' || item.type === 'text') &&
    Object.hasOwn(item, 'text'),
  );
}

export function flattenTextBlocks(value: unknown): string | null {
  if (Array.isArray(value) && value.length > 0 && value.every(isTextBlock)) {
    return value.map((item) => prettyValue((item as Record<string, unknown>).text)).join('\n');
  }
  const item = record(value);
  if (item && Array.isArray(item.content) && item.content.length > 0 && item.content.every(isTextBlock)) {
    return flattenTextBlocks(item.content);
  }
  return null;
}

function stripEnvelope(text: string): { text: string; exitCode: number | null; wallMs: number | null } {
  const lines = text.split('\n');
  let exitCode: number | null = null;
  let wallMs: number | null = null;
  let index = 0;
  while (index < lines.length && ENVELOPE_LINE.test(lines[index].trim())) {
    const line = lines[index].trim();
    const exit = /^Process exited with code (-?\d+)$/.exec(line) ?? /^Exit code:\s*(-?\d+)/.exec(line);
    if (exit) exitCode = Number(exit[1]);
    const wall = /^Wall time:?\s*([\d.]+)\s*s/.exec(line);
    if (wall) wallMs = Number(wall[1]) * 1000;
    index += 1;
    if (line === 'Output:') break;
  }
  return { text: lines.slice(index).join('\n'), exitCode, wallMs };
}

function commandText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
    const parts = value as string[];
    if (parts.length === 3 && SHELL_WRAPPERS.has(parts[0]) && /^-l?c$/.test(parts[1])) return parts[2];
    return parts.join(' ');
  }
  return null;
}

function commandFromArguments(args: unknown): string {
  const argsRecord = record(args);
  if (argsRecord) {
    for (const key of ['cmd', 'command', 'commandLine']) {
      const text = commandText(argsRecord[key]);
      if (text !== null) return text;
    }
    return prettyValue(args);
  }
  return commandText(args) ?? prettyValue(args);
}

interface CommandResult {
  output: string;
  exitCode: number | null;
  durationMs: number | null;
}

function commandResult(value: unknown, readEnvelope = true): CommandResult {
  if (value === null || value === undefined) return { output: '', exitCode: null, durationMs: null };
  const blocks = flattenTextBlocks(value);
  if (blocks !== null) return commandResult(blocks, readEnvelope);
  if (typeof value === 'string') {
    if (!readEnvelope) return { output: value.replace(/\n+$/, ''), exitCode: null, durationMs: null };
    const stripped = stripEnvelope(value);
    return { output: stripped.text.replace(/\n+$/, ''), exitCode: stripped.exitCode, durationMs: stripped.wallMs };
  }
  const item = record(value);
  if (!item) return { output: prettyValue(value), exitCode: null, durationMs: null };
  const metadata = record(item.metadata);
  const exitCode = num(item.exit_code) ?? num(item.exitCode) ?? num(metadata?.exit_code) ?? null;
  const seconds = num(item.wall_time_seconds) ?? num(item.duration_seconds) ?? num(metadata?.duration_seconds);
  const stdout = item.output ?? item.stdout ?? item.aggregated_output;
  const body = stdout ?? item.formatted_output;
  const nested = body === undefined ? null : commandResult(body, stdout == null);
  const stderr = str(item.stderr);
  const output = [nested?.output ?? '', stderr ?? ''].filter((part) => part.length > 0).join('\n');
  if (body === undefined && stderr === null) {
    const rest = Object.fromEntries(Object.entries(item).filter(([key]) => !PROTOCOL_FIELDS.has(key)));
    return { output: prettyValue(rest), exitCode, durationMs: seconds === null ? null : seconds * 1000 };
  }
  return {
    output,
    exitCode: exitCode ?? nested?.exitCode ?? null,
    durationMs: seconds !== null ? seconds * 1000 : (nested?.durationMs ?? null),
  };
}

export function stdinWaitDuration(name: string, result: unknown): number | null {
  if (name !== 'write_stdin' && name !== 'functions.write_stdin') return null;
  const { durationMs } = commandResult(result);
  return durationMs !== null && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null;
}

function closingParen(source: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return source.length;
}

interface ScriptCallSite {
  tool: string;
  object: string;
}

const OBJECT_KEYS = ['cmd', 'command', 'query', 'path', 'file', 'url', 'id', 'statement', 'name', 'q'];

function callObject(argumentText: string): string {
  for (const key of OBJECT_KEYS) {
    const match = new RegExp(`\\b${key}\\s*:\\s*(["'\`])((?:\\\\.|(?!\\1).)*)\\1`).exec(argumentText);
    if (match) return match[2];
    const numeric = new RegExp(`\\b${key}\\s*:\\s*(-?\\d+)`).exec(argumentText);
    if (numeric) return numeric[1];
  }
  const compact = argumentText.replace(/\s+/g, ' ').trim();
  return compact.length > 120 ? `${compact.slice(0, 120)}…` : compact;
}

export function scriptCallSites(source: string): ScriptCallSite[] {
  const sites: ScriptCallSite[] = [];
  const pattern = /\btools\.([A-Za-z_$][\w$]*)\s*\(/g;
  for (const match of source.matchAll(pattern)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = closingParen(source, open);
    sites.push({ tool: match[1], object: callObject(source.slice(open + 1, close)) });
  }
  return sites;
}

function isCommandTool(name: string | null): boolean {
  return name !== null && COMMAND_TOOLS.has(name);
}

function looksLikeCommandResult(value: unknown): boolean {
  const item = record(value);
  return Boolean(
    item &&
    (Object.hasOwn(item, 'exit_code') ||
      Object.hasOwn(item, 'chunk_id') ||
      Object.hasOwn(item, 'wall_time_seconds') ||
      record(item.metadata)?.exit_code !== undefined),
  );
}

function subResult(value: unknown, site: ScriptCallSite | null): Omit<ScriptSubcall, 'tool' | 'isCommand' | 'object'> {
  const item = record(value);
  if (item && (item.status === 'fulfilled' || item.status === 'rejected') && Object.keys(item).length <= 3) {
    if (item.status === 'rejected') {
      const reason = record(item.reason);
      const text = str(item.reason) ?? str(reason?.message) ?? prettyValue(item.reason);
      return { status: 'failure', exitCode: null, text, durationMs: null };
    }
    return subResult(item.value, site);
  }
  if (isCommandTool(site?.tool ?? null) || looksLikeCommandResult(value)) {
    const result = commandResult(value);
    return {
      status: result.exitCode === null ? 'unknown' : result.exitCode === 0 ? 'success' : 'failure',
      exitCode: result.exitCode,
      text: result.output,
      durationMs: result.durationMs,
    };
  }
  const text = flattenTextBlocks(value);
  const failed = item?.isError === true || Object.hasOwn(item ?? {}, 'Err');
  return {
    status: failed ? 'failure' : item?.isError === false ? 'success' : 'unknown',
    exitCode: null,
    durationMs: null,
    text: text ?? (item && Object.hasOwn(item, 'Err') ? prettyValue(item.Err) : prettyValue(value)),
  };
}

function scriptSource(args: unknown): string {
  const argsRecord = record(args);
  if (argsRecord) {
    for (const key of ['code', 'source', 'script', 'input']) {
      if (typeof argsRecord[key] === 'string') return argsRecord[key] as string;
    }
    return prettyValue(args);
  }
  return prettyValue(args);
}

function scriptResultValue(result: unknown): unknown {
  if (Array.isArray(result) && result.length > 0 && result.every(isTextBlock)) {
    const parts = result.map((item) => (item as Record<string, unknown>).text);
    const rest: unknown[] = [];
    for (const [index, part] of parts.entries()) {
      if (typeof part !== 'string') {
        rest.push(part);
        continue;
      }
      const text = index === 0 ? stripEnvelope(part).text : part;
      if (text.trim()) rest.push(parseJsonText(text));
    }
    return rest.length === 1 ? rest[0] : rest.length === 0 ? '' : rest;
  }
  if (typeof result === 'string') {
    const text = stripEnvelope(result).text;
    return parseJsonText(text);
  }
  return result;
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return text.replace(/\n+$/, '');
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text.replace(/\n+$/, '');
  }
}

function readableOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string')) {
    return (value as string[]).map((part) => part.replace(/\n+$/, '')).join('\n\n');
  }
  return flattenTextBlocks(value) ?? prettyValue(value);
}

function isSettlement(value: unknown): boolean {
  const item = record(value);
  return Boolean(item && (item.status === 'fulfilled' || item.status === 'rejected'));
}

function scriptView(input: ToolCallInput): ScriptView {
  const source = scriptSource(input.arguments);
  const sites = scriptCallSites(source);
  const settled = /Promise\.allSettled\s*\(/.test(source);
  const value = scriptResultValue(input.result);
  let subcalls: ScriptSubcall[] = [];
  let output: string | null = null;
  const site = (index: number, count: number) => (sites.length === count ? sites[index] : null);
  const named = record(value);
  if (Array.isArray(value) && value.length > 0 && value.every(isSettlement)) {
    subcalls = value.map((entry, index) => {
      const callSite = site(index, value.length);
      return {
        tool: callSite?.tool ?? null,
        isCommand: isCommandTool(callSite?.tool ?? null),
        object: callSite?.object ?? '',
        ...subResult(entry, callSite),
      };
    });
  } else if (
    named &&
    Object.keys(named).length > 0 &&
    Object.values(named).every((entry) => isSettlement(entry) || flattenTextBlocks(entry) !== null)
  ) {
    const entries = Object.entries(named);
    subcalls = entries.map(([key, entry], index) => {
      const callSite = site(index, entries.length);
      return {
        tool: callSite?.tool ?? key,
        isCommand: isCommandTool(callSite?.tool ?? null),
        object: callSite?.object ?? key,
        ...subResult(entry, callSite),
      };
    });
  } else if (input.result !== null && input.result !== undefined) {
    output = readableOutput(value);
    subcalls = sites.map((callSite) => ({
      tool: callSite.tool,
      isCommand: isCommandTool(callSite.tool),
      object: callSite.object,
      status: 'unknown' as const,
      exitCode: null,
      text: '',
      durationMs: null,
    }));
  }
  return {
    kind: 'script',
    source,
    settled,
    subcalls,
    output,
    failures: subcalls.filter((call) => call.status === 'failure').length,
  };
}

function patchTextFromArguments(args: unknown): string | null {
  if (typeof args === 'string') return args;
  const argsRecord = record(args);
  if (!argsRecord) return null;
  for (const key of ['input', 'patch']) {
    if (typeof argsRecord[key] === 'string') return argsRecord[key] as string;
  }
  return null;
}

function countLines(file: PatchFile): PatchFile {
  return {
    ...file,
    added: file.lines.filter((line) => line.type === 'add').length,
    removed: file.lines.filter((line) => line.type === 'del').length,
  };
}

export function parsePatchText(text: string): PatchFile[] {
  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  for (const line of text.split('\n')) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      current = {
        path: header[2].trim(),
        op: header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'update',
        moveTo: null,
        lines: [],
        added: 0,
        removed: 0,
      };
      files.push(current);
      continue;
    }
    if (!current) continue;
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) {
      current.moveTo = move[1].trim();
      continue;
    }
    if (line.startsWith('*** ')) continue;
    if (line.startsWith('@@')) current.lines.push({ type: 'hunk', text: line.slice(2).trim() });
    else if (line.startsWith('+')) current.lines.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) current.lines.push({ type: 'del', text: line.slice(1) });
    else if (line.startsWith(' ')) current.lines.push({ type: 'ctx', text: line.slice(1) });
  }
  return files.map(countLines);
}

function unifiedDiffLines(diff: string): PatchLine[] {
  const lines: PatchLine[] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('@@')) lines.push({ type: 'hunk', text: line.replace(/^@@[^@]*@@\s?/, '') });
    else if (line.startsWith('+')) lines.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) lines.push({ type: 'del', text: line.slice(1) });
    else if (line.startsWith(' ')) lines.push({ type: 'ctx', text: line.slice(1) });
  }
  return lines;
}

function contentLines(content: unknown, type: 'add' | 'del'): PatchLine[] {
  if (typeof content !== 'string') return [];
  return content
    .replace(/\n$/, '')
    .split('\n')
    .map((text) => ({ type, text }));
}

export function patchFilesFromChanges(changes: unknown): PatchFile[] {
  const changesRecord = record(changes);
  if (!changesRecord) return [];
  return Object.entries(changesRecord).map(([path, raw]) => {
    const change = record(raw) ?? {};
    const tagged = record(change.update) ?? record(change.add) ?? record(change.delete);
    const op: PatchFile['op'] =
      change.type === 'add' || record(change.add)
        ? 'add'
        : change.type === 'delete' || record(change.delete)
          ? 'delete'
          : 'update';
    const detail = tagged ?? change;
    const diff = str(detail.unified_diff) ?? str(detail.diff);
    const lines = diff ? unifiedDiffLines(diff) : contentLines(detail.content, op === 'delete' ? 'del' : 'add');
    return countLines({ path, op, moveTo: str(detail.move_path), lines, added: 0, removed: 0 });
  });
}

function patchView(input: ToolCallInput): PatchView {
  const text = patchTextFromArguments(input.arguments);
  const files = text ? parsePatchText(text) : patchFilesFromChanges(input.arguments);
  const result = input.result;
  const parsed = result === null || result === undefined ? null : commandResult(result);
  const output = parsed?.output ?? null;
  const applied =
    parsed === null
      ? null
      : parsed.exitCode !== null
        ? parsed.exitCode === 0
        : /^(?:Success\.|Done!)/.test(output ?? '')
          ? true
          : null;
  return {
    kind: 'patch',
    files,
    output: output && output.trim() ? output.replace(/\n+$/, '') : null,
    applied: input.status === 'failure' ? false : input.status === 'success' ? true : applied,
  };
}

export function mcpResultText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const item = record(value);
  if (item && Object.hasOwn(item, 'Ok')) return mcpResultText(item.Ok);
  if (item && Object.hasOwn(item, 'Err')) return prettyValue(item.Err);
  const text = flattenTextBlocks(value);
  if (text !== null) return text;
  if (item && Array.isArray(item.content) && item.content.length === 0) {
    return item.structuredContent !== undefined ? prettyValue(item.structuredContent) : '';
  }
  return prettyValue(value);
}

function mcpName(input: ToolCallInput): { server: string | null; tool: string } | null {
  if (input.mcp && (input.mcp.server || input.mcp.tool)) {
    return { server: input.mcp.server, tool: input.mcp.tool ?? input.name };
  }
  const prefixed = /^mcp__(.+?)__(.+)$/.exec(input.name);
  if (prefixed) return { server: prefixed[1], tool: prefixed[2] };
  return null;
}

export function readableResult(value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < 5; depth += 1) {
    const blocks = flattenTextBlocks(current);
    if (blocks !== null) {
      current = parseJsonText(stripEnvelope(blocks).text);
      continue;
    }
    if (typeof current === 'string') {
      const next = parseJsonText(stripEnvelope(current).text);
      if (next === current) break;
      current = next;
      continue;
    }
    break;
  }
  return current;
}

export function withoutProtocol(value: unknown, depth = 0): unknown {
  if (depth > 8) return value;
  const text = flattenTextBlocks(value);
  if (text !== null) return parseJsonText(text);
  if (Array.isArray(value)) return value.map((item) => withoutProtocol(item, depth + 1));
  const item = record(value);
  if (!item) return value;
  if ((item.status === 'fulfilled' || item.status === 'rejected') && Object.keys(item).length <= 3) {
    return withoutProtocol(item.status === 'fulfilled' ? item.value : item.reason, depth + 1);
  }
  return Object.fromEntries(
    Object.entries(item)
      .filter(([key]) => !PROTOCOL_FIELDS.has(key))
      .map(([key, child]) => [key, withoutProtocol(child, depth + 1)]),
  );
}

function isPatchCall(input: ToolCallInput): boolean {
  if (input.name === 'apply_patch') return true;
  const text = patchTextFromArguments(input.arguments);
  return text !== null && text.trimStart().startsWith('*** Begin Patch');
}

function isScriptCall(input: ToolCallInput): boolean {
  if (!SCRIPT_TOOLS.has(input.name)) return false;
  const args = record(input.arguments);
  if (args && (args.cmd !== undefined || args.command !== undefined)) return false;
  return true;
}

export function toolView(input: ToolCallInput): ToolView {
  if (isPatchCall(input)) return patchView(input);
  if (COMMAND_TOOLS.has(input.name) || (SCRIPT_TOOLS.has(input.name) && !isScriptCall(input))) {
    const result = commandResult(input.result);
    return {
      kind: 'command',
      command: commandFromArguments(input.arguments),
      exitCode: result.exitCode,
      output: result.output,
      durationMs: input.durationMs ?? result.durationMs,
    };
  }
  if (isScriptCall(input)) return scriptView(input);
  const mcp = mcpName(input);
  if (mcp) {
    return {
      kind: 'mcp',
      server: mcp.server,
      tool: mcp.tool,
      arguments: withoutProtocol(input.arguments),
      result: mcpResultText(input.result),
    };
  }
  return {
    kind: 'unknown',
    name: input.name,
    arguments: withoutProtocol(input.arguments),
    result: withoutProtocol(input.result),
  };
}

export function clampText(
  text: string,
  maxLines: number,
  maxChars: number,
): { text: string; clamped: boolean; lines: number } {
  const lines = text.split('\n');
  let clampedText = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : text;
  if (clampedText.length > maxChars) clampedText = clampedText.slice(0, maxChars);
  return { text: clampedText, clamped: clampedText.length < text.length, lines: lines.length };
}

export type SubcallAction = 'command' | 'read' | 'search' | 'write' | null;

export function subcallAction(call: ScriptSubcall): SubcallAction {
  if (call.isCommand) return 'command';
  const name = subcallToolName(call);
  if (/(?:^|_)(?:get|read|show|fetch|list|cat|view|open)(?:_|$)/i.test(name)) return 'read';
  if (/(?:^|_)(?:search|query|find|lookup|grep)(?:_|$)/i.test(name)) return 'search';
  if (/(?:^|_)(?:write|update|set|create|add|put|save|delete|remove|edit|patch)(?:_|$)/i.test(name)) return 'write';
  return null;
}

export function subcallToolName(call: ScriptSubcall): string {
  return (call.tool ?? '').replace(/^mcp__.+?__/, '');
}

export function scriptFailureCount(input: ToolCallInput): number {
  const view = toolView(input);
  return view.kind === 'script' ? view.failures : 0;
}
