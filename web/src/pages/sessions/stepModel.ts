import {
  BookPlus,
  ChartColumn,
  CircleCheck,
  Database,
  FileText,
  GraduationCap,
  Inbox,
  PenLine,
  Plug,
  Send,
  Terminal,
  Code,
  type LucideIcon,
} from 'lucide-react';

import type { useMessage } from '../../i18n';
import type { DrawerOutboundMsg } from '../../hooks/useSessionDetail';
import { durationText } from './ToolCallBody';
import type { GridCell } from './ValueTable';
import { flattenOptionsFor } from './fieldOptions';
import {
  mcpResultText,
  readableResult,
  subcallAction,
  subcallToolName,
  toolView,
  withoutProtocol,
  type CommandView,
  type PatchView,
  type ScriptView,
  type ToolCallStatus,
  type ToolView,
} from './toolCallView';
import {
  flattenWithIds,
  formatCost,
  inlineResult,
  parseJsonContainer,
  refPath,
  type FlattenOptions,
  type RefKind,
  type ValueRow,
} from './valueRows';

type MessageRenderer = ReturnType<typeof useMessage>;

export type SummaryPart =
  | { t: 'text'; text: string; muted?: boolean }
  | { t: 'mono'; text: string; muted?: boolean }
  | { t: 'tone'; text: string; tone: 'warning' | 'positive' | 'danger'; mono?: boolean }
  | { t: 'line'; parts: { text: string; to?: string }[] };

export interface DiffLine {
  type: 'add' | 'del';
  text: string;
}

export interface SubLine {
  action: string | null;
  object: string;
  result: string;
  failed: boolean;
}

export type Block =
  | { t: 'reading'; text: string; markdown: boolean }
  | { t: 'code'; text: string }
  | { t: 'output'; text: string }
  | { t: 'diff'; lines: DiffLine[] }
  | { t: 'grid'; columns: string[]; rows: GridCell[][] }
  | { t: 'rows'; rows: ValueRow[]; caption?: string }
  | { t: 'tags'; label: string; items: string[]; total: number }
  | { t: 'source'; label: string; items: string[] }
  | { t: 'subcalls'; items: SubLine[] }
  | { t: 'tool'; view: ToolView }
  | { t: 'widget'; description: string | null; id: string | null; publication: string | null }
  | { t: 'error'; text: string };

export interface StepModel {
  type: string;
  icon: LucideIcon;
  label: string;
  summary: SummaryPart[];
  actor: string | null;
  duration: string;
  status: ToolCallStatus | null;
  blocks: Block[];
  detail: { rows: ValueRow[]; ids: string[] };
  raw: unknown;
}

export interface StepCallInput {
  name: string;
  arguments: unknown;
  result: unknown;
  status: ToolCallStatus;
  durationMs: number | null;
  mcp?: { server: string | null; tool: string | null } | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function argsOf(value: unknown): Record<string, unknown> {
  return record(parseJsonContainer(value)) ?? {};
}

function baseName(name: string, mcp: StepCallInput['mcp']): string {
  if (mcp?.tool) return mcp.tool;
  return name.replace(/^mcp__.+?__/, '');
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim().length > 0) ?? '';
}

function lineCount(text: string): number {
  return text.replace(/\n+$/, '').split('\n').length;
}

export function shortPath(path: string): string {
  return path.replace(/^\/workspace\/[^/]+\//, '');
}

export function isInstructionFile(path: string): boolean {
  const name = path.split('/').pop() ?? path;
  return name === 'CLAUDE.local.md' || name === 'CLAUDE.static.md' || /(?:^|\/)\.agent-instructions\//.test(path);
}

function resultText(result: unknown): string | null {
  if (result === null || result === undefined) return null;
  const text = mcpResultText(result);
  return text && text.trim() !== '' ? text : null;
}

function failureText(call: StepCallInput): string | null {
  if (call.status !== 'failure') return null;
  return resultText(call.result);
}

function emptyDetail(): StepModel['detail'] {
  return { rows: [], ids: [] };
}

function raw(call: StepCallInput): unknown {
  const out: Record<string, unknown> = { name: call.name, arguments: call.arguments };
  if (call.result !== null && call.result !== undefined) out.output = call.result;
  return out;
}

function callDetail(
  call: StepCallInput,
  args: unknown,
  skip: string[],
  options: FlattenOptions,
  m: MessageRenderer,
  displayed = false,
): StepModel['detail'] {
  const source = record(parseJsonContainer(args));
  const rest = source ? Object.fromEntries(Object.entries(source).filter(([key]) => !skip.includes(key))) : args;
  const { rows, ids } = flattenWithIds(rest, options);
  if (call.durationMs !== null && !displayed) {
    rows.push({
      path: [options.durationLabel ?? ''],
      label: options.durationLabel ?? '',
      text: durationText(call.durationMs, m),
      raw: null,
      list: null,
      kind: 'text',
    });
  }
  const text = resultText(call.result);
  if (!displayed && text !== null && text.length <= 200 && !text.includes('\n')) {
    const label = m({ key: 'sessionReading.stepFieldResult', params: {} });
    rows.push({ path: [label], label, text, raw: null, list: null, kind: 'text' });
  }
  return { rows, ids };
}

function textRow(label: string, text: string, kind: ValueRow['kind'] = 'text'): ValueRow {
  return { path: [label], label, text, raw: null, list: null, kind };
}

function tagsRow(label: string, items: string[]): ValueRow {
  return { ...textRow(label, items.join('、'), 'tags'), tags: items.slice(0, 8), tagsTotal: items.length };
}

export function parseTextTable(text: string): { columns: string[]; rows: string[][] } | null {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  if (lines.length < 2) return null;
  if (lines.some((line) => /^===.*===$/.test(line.trim()))) return null;
  const header = lines[0].trim().split(/\s+/);
  const hasRule = /^[-\s]+$/.test(lines[1]) && lines[1].includes('-');
  if (header.length < 2 && !hasRule) return null;
  const body = lines.slice(hasRule ? 2 : 1);
  if (hasRule) {
    const spans = [...lines[1].matchAll(/-+/g)].map((match) => match.index ?? 0);
    if (spans.length === header.length) {
      const cut = (line: string) =>
        spans.map((start, index) => line.slice(start, index + 1 < spans.length ? spans[index + 1] : undefined).trim());
      const onGrid = (line: string) => spans.slice(1).every((start) => line.slice(start - 2, start) === '  ');
      const aligned = onGrid(lines[1]) && body.length > 0 && onGrid(body[0]);
      const rows: string[][] = [];
      for (const line of body) {
        if (aligned && rows.length > 0 && !onGrid(line)) {
          const last = rows[rows.length - 1];
          last[last.length - 1] = `${last[last.length - 1]}↵${line.trim()}`;
        } else {
          rows.push(cut(line));
        }
      }
      return { columns: header, rows };
    }
  }
  const split = (line: string) => {
    const wide = line.trim().split(/\s{2,}/);
    if (wide.length === header.length) return wide;
    const words = line.trim().split(/\s+/);
    return [...words.slice(0, header.length - 1), words.slice(header.length - 1).join(' ')];
  };
  return { columns: header, rows: body.map(split) };
}

export function formatSql(sql: string): string {
  if (sql.includes('\n')) return sql;
  return sql.replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|LIMIT|LEFT JOIN|JOIN|HAVING)\b/gi, '\n$1').trim();
}

const TABLE_NOUNS: Record<string, { noun: string; ref: RefKind | null }> = {
  statements: { noun: 'sessionReading.stepNounStatements', ref: 'statement' },
  statement_fragments: { noun: 'sessionReading.stepNounFragments', ref: 'fragment' },
  fragments: { noun: 'sessionReading.stepNounFragments', ref: 'fragment' },
  entities: { noun: 'sessionReading.stepNounEntities', ref: 'entity' },
  events: { noun: 'sessionReading.stepNounEvents', ref: 'event' },
  occurrences: { noun: 'sessionReading.stepNounEvents', ref: 'occurrence' },
  observations: { noun: 'sessionReading.stepNounObservations', ref: null },
  clarification_requests: { noun: 'sessionReading.stepNounClarifications', ref: null },
  journal: { noun: 'sessionReading.stepNounJournal', ref: null },
  traces: { noun: 'sessionReading.stepNounTraces', ref: null },
  relations: { noun: 'sessionReading.stepNounRelations', ref: null },
  places: { noun: 'sessionReading.stepNounPlaces', ref: null },
};

const FILTER_COLUMNS: Record<string, RefKind> = {
  fragment_id: 'fragment',
  statement_fragment_id: 'fragment',
  statement_id: 'statement',
  entity_id: 'entity',
  event_id: 'event',
  occurrence_id: 'occurrence',
};

export function sqlSubject(sql: string): { table: string; filter: { column: string; value: string } | null } | null {
  const from = /\bFROM\s+([a-z_][a-z0-9_]*)/i.exec(sql);
  if (!from) return null;
  const where = /\bWHERE\s+(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*=\s*(?:'([^']*)'|(\d+))/i.exec(sql);
  return {
    table: from[1].toLowerCase(),
    filter: where ? { column: where[1].toLowerCase(), value: where[2] ?? where[3] } : null,
  };
}

const OP_NOUNS: Record<string, string> = {
  'query-statements': 'sessionReading.stepNounStatements',
  'list-statements': 'sessionReading.stepNounStatements',
  'query-events': 'sessionReading.stepNounEvents',
  'query-observations': 'sessionReading.stepNounObservations',
  'list-observations': 'sessionReading.stepNounObservations',
  'query-evolved-observations': 'sessionReading.stepNounObservations',
  'query-journal': 'sessionReading.stepNounJournal',
  'query-traces': 'sessionReading.stepNounTraces',
  'query-relations': 'sessionReading.stepNounRelations',
  'query-places': 'sessionReading.stepNounPlaces',
  'query-key-people': 'sessionReading.stepNounPeople',
  'list-entities': 'sessionReading.stepNounEntities',
  'list-fragments': 'sessionReading.stepNounFragments',
};
const OP_GETS: Record<string, { noun: string; ref: RefKind }> = {
  'get-fragment': { noun: 'sessionReading.stepNounFragments', ref: 'fragment' },
  'get-entity': { noun: 'sessionReading.stepNounEntities', ref: 'entity' },
  'get-event': { noun: 'sessionReading.stepNounEvents', ref: 'event' },
};

function lineOf(parts: { text: string; to?: string }[]): SummaryPart {
  return { t: 'line', parts };
}

function queryStep(call: StepCallInput, m: MessageRenderer, options: FlattenOptions): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const op = str(args.op) ?? '';
  const argv = Array.isArray(args.argv) ? args.argv : [];
  const text = call.status === 'failure' ? null : resultText(call.result);
  const table = text ? parseTextTable(text) : null;
  const jsonCells = table && table.columns.length === 1 ? table.rows.map((row) => parseJsonContainer(row[0])) : null;
  const jsonValue =
    jsonCells && jsonCells.some((cell) => cell !== null && typeof cell === 'object')
      ? jsonCells.length === 1
        ? jsonCells[0]
        : jsonCells
      : null;
  const parsed = jsonValue === null ? table : null;
  const rowsN = table?.rows.length ?? null;
  const sep = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
  const sql = op === 'query-sql' ? str(argv[0]) : null;
  const subject = sql ? sqlSubject(sql) : null;
  const known = subject ? TABLE_NOUNS[subject.table] : undefined;
  let rowKind: RefKind | null = known?.ref ?? null;
  let rowsShown = false;
  const pieces: { text: string; to?: string }[] = [];
  if (op === 'query-sql') {
    if (subject) {
      const noun = known ? m({ key: known.noun as never, params: {} } as never) : subject.table;
      pieces.push({ text: m({ key: 'sessionReading.stepQueryOf', params: { what: noun } }) });
      if (subject.filter) {
        const kind = FILTER_COLUMNS[subject.filter.column];
        const value = subject.filter.value;
        const idColumn = subject.filter.column === 'id' || subject.filter.column.endsWith('_id');
        pieces.push(
          kind && /^\d+$/.test(value)
            ? { text: options.ref(kind, value), to: refPath(kind, value) ?? undefined }
            : { text: idColumn && /^\d+$/.test(value) ? `#${value}` : value },
        );
      }
    } else {
      pieces.push({
        text:
          rowsN === null
            ? m({ key: 'sessionReading.stepQuerySqlOnly', params: {} })
            : m({ key: 'sessionReading.stepQuerySql', params: { n: rowsN } }),
      });
      rowsShown = true;
    }
  } else if (op === 'query-fragment-batches') {
    rowKind = null;
    pieces.push({
      text: m({ key: 'sessionReading.stepQueryBatches', params: { minutes: String(argv[0] ?? 20) } }),
    });
  } else if (op === 'query-clarification-requests') {
    const status = String(argv[0] ?? 'open');
    const word =
      status === 'asked'
        ? m({ key: 'sessionReading.stepStatusAsked', params: {} })
        : status === 'due'
          ? m({ key: 'sessionReading.stepStatusDue', params: {} })
          : m({ key: 'sessionReading.stepStatusOpen', params: {} });
    pieces.push({ text: m({ key: 'sessionReading.stepQueryClarifications', params: { status: word } }) });
    if (argv[1] !== undefined) {
      pieces.push({ text: m({ key: 'sessionReading.stepQueryLimit', params: { n: Number(argv[1]) || 0 } }) });
    }
  } else if (op === 'query-person') {
    pieces.push({ text: m({ key: 'sessionReading.stepQueryPerson', params: { name: String(argv[0] ?? '') } }) });
  } else if (Object.hasOwn(OP_GETS, op)) {
    const get = OP_GETS[op];
    const id = String(argv[0] ?? '');
    rowKind = get.ref;
    pieces.push({
      text: m({
        key: 'sessionReading.stepGetOf',
        params: { what: m({ key: get.noun as never, params: {} } as never) },
      }),
    });
    if (id) pieces.push({ text: options.ref(get.ref, id), to: refPath(get.ref, id) ?? undefined });
  } else if (Object.hasOwn(OP_NOUNS, op)) {
    pieces.push({
      text: m({
        key: 'sessionReading.stepQueryOf',
        params: { what: m({ key: OP_NOUNS[op] as never, params: {} } as never) },
      }),
    });
    if (op === 'list-entities') rowKind = 'entity';
    if (op === 'list-fragments') rowKind = 'fragment';
  } else {
    pieces.push({ text: op });
  }
  if (rowsN !== null && !rowsShown)
    pieces.push({ text: m({ key: 'sessionReading.stepGotRows', params: { n: rowsN } }) });
  const parts: { text: string; to?: string }[] = [];
  pieces.forEach((piece, index) => {
    parts.push(piece);
    if (index < pieces.length - 1) parts.push({ text: sep });
  });
  const blocks: Block[] = [];
  const hiddenIds: string[] = [];
  if (sql) blocks.push({ t: 'code', text: formatSql(sql) });
  if (parsed) {
    const columns = parsed.columns.slice(0, 4);
    blocks.push({
      t: 'grid',
      columns: columns.map((column) => options.label(column)),
      rows: parsed.rows.map((row) =>
        columns.map((column, index): GridCell => {
          const cell = row[index] ?? '';
          if (column !== 'id' || !/^\d+$/.test(cell)) return cell;
          return { text: `#${cell}`, to: rowKind ? (refPath(rowKind, cell) ?? undefined) : undefined };
        }),
      ),
    });
  } else if (text) {
    const value = jsonValue ?? parseJsonContainer(text);
    if (value !== null && typeof value === 'object') {
      const { rows, ids } = flattenWithIds(value, options);
      if (rows.length > 0) blocks.push({ t: 'rows', rows });
      hiddenIds.push(...ids);
    } else blocks.push({ t: 'output', text });
  }
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  const detail = callDetail(call, call.arguments, [], options, m);
  detail.ids.push(...hiddenIds);
  return { summary: [lineOf(parts)], blocks, detail };
}

function idFrom(text: string | null, fields: Record<string, unknown>): string | null {
  const fromText = text ? /\bid[=:]\s*#?(\d+)/i.exec(text) : null;
  if (fromText) return fromText[1];
  for (const key of ['id', 'statement_id', 'target_id']) {
    const value = fields[key];
    if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) return String(value);
  }
  return null;
}

function writeStep(
  call: StepCallInput,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> & { actor: string | null } {
  const args = argsOf(call.arguments);
  const op = str(args.op) ?? '';
  const fields = argsOf(args.fields);
  const text = resultText(call.result);
  const id = idFrom(call.status === 'failure' ? null : text, fields);
  const summary: SummaryPart[] = [
    { t: 'text', text: writeOpLabel(op, m) },
    ...(id ? [{ t: 'text' as const, text: `#${id}` }] : []),
  ];
  const fromFields = flattenWithIds(args.fields ?? {}, options);
  const fromArgv = flattenWithIds({ argv: args.argv ?? [] }, options);
  const rows = [...fromFields.rows, ...fromArgv.rows];
  const ids = [...fromFields.ids, ...fromArgv.ids];
  const blocks: Block[] = [];
  if (rows.length > 0) blocks.push({ t: 'rows', rows });
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  const detailArgs = Object.fromEntries(
    Object.entries(args).filter(([key]) => key !== 'fields' && key !== 'op' && key !== 'argv'),
  );
  const detail = callDetail(call, detailArgs, [], options, m);
  detail.ids.push(...ids);
  return { summary, blocks, detail, actor: str(args.actor) };
}

function writeOpLabel(op: string, m: MessageRenderer): string {
  const known: Record<string, string> = {
    'add-compiler-run': m({ key: 'sessionReading.stepOpCompilerRun', params: {} }),
    'submit-check': m({ key: 'sessionReading.stepOpSubmitCheck', params: {} }),
    'correct-statement': m({ key: 'sessionReading.stepOpCorrectStatement', params: {} }),
  };
  return Object.hasOwn(known, op) ? known[op] : op;
}

function textLines(text: string, type: DiffLine['type']): DiffLine[] {
  if (text === '') return [];
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => ({ type, text: line }));
}

function pathBadges(path: string, added: number, removed: number, m: MessageRenderer): SummaryPart[] {
  return [
    { t: 'mono', text: shortPath(path) },
    ...(isInstructionFile(path)
      ? [
          {
            t: 'tone' as const,
            tone: 'warning' as const,
            text: m({ key: 'sessionReading.stepInstructionFile', params: {} }),
          },
        ]
      : []),
    { t: 'tone', tone: 'positive', mono: true, text: `+${added}` },
    { t: 'tone', tone: 'danger', mono: true, text: `−${removed}` },
  ];
}

function editStep(
  call: StepCallInput,
  base: string,
  view: ToolView,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> | null {
  const args = argsOf(call.arguments);
  if (view.kind === 'patch') return patchStep(call, view, m, options);
  const path = str(args.file_path) ?? str(args.path);
  if (!path) return null;
  let lines: DiffLine[] = [];
  if (base === 'Edit') {
    lines = [...textLines(str(args.old_string) ?? '', 'del'), ...textLines(str(args.new_string) ?? '', 'add')];
  } else if (base === 'MultiEdit' && Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      const item = record(edit);
      lines.push(...textLines(str(item?.old_string) ?? '', 'del'), ...textLines(str(item?.new_string) ?? '', 'add'));
    }
  } else if (typeof args.content === 'string') lines = textLines(args.content, 'add');
  const added = lines.filter((line) => line.type === 'add').length;
  const removed = lines.filter((line) => line.type === 'del').length;
  const blocks: Block[] = lines.length > 0 ? [{ t: 'diff', lines }] : [];
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  return {
    summary: pathBadges(path, added, removed, m),
    blocks,
    detail: callDetail(
      call,
      call.arguments,
      ['file_path', 'path', 'old_string', 'new_string', 'content', 'edits'],
      options,
      m,
    ),
  };
}

function patchStep(
  call: StepCallInput,
  view: PatchView,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const first = view.files[0];
  const added = view.files.reduce((total, file) => total + file.added, 0);
  const removed = view.files.reduce((total, file) => total + file.removed, 0);
  const summary = first ? pathBadges(first.path, added, removed, m) : [];
  if (view.files.length > 1) {
    summary.splice(1, 0, {
      t: 'text',
      muted: true,
      text: m({ key: 'sessionReading.toolMoreFiles', params: { n: view.files.length - 1 } }),
    });
  }
  const lines: DiffLine[] = view.files.flatMap((file) =>
    file.lines
      .filter((line) => line.type === 'add' || line.type === 'del')
      .map((line) => ({ type: line.type as DiffLine['type'], text: line.text })),
  );
  const blocks: Block[] = lines.length > 0 ? [{ t: 'diff', lines }] : [];
  if (view.output && (view.applied !== true || call.status === 'failure'))
    blocks.push({ t: 'error', text: view.output });
  return { summary, blocks, detail: callDetail(call, {}, [], options, m) };
}

function readStep(call: StepCallInput, m: MessageRenderer, options: FlattenOptions): Partial<StepModel> | null {
  const args = argsOf(call.arguments);
  const path = str(args.file_path) ?? str(args.path);
  if (!path) return null;
  const text = call.status === 'failure' ? null : resultText(call.result);
  const lines = text ? lineCount(text) : null;
  const blocks: Block[] = [];
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  const duration = durationText(call.durationMs, m);
  const linesText = lines === null ? '' : m({ key: 'sessionReading.stepLines', params: { n: lines } });
  return {
    summary: [{ t: 'mono', text: shortPath(path) }],
    duration: [linesText, duration].filter(Boolean).join(m({ key: 'sessionTurns.usage.clauseSeparator', params: {} })),
    blocks,
    detail: callDetail(call, call.arguments, ['file_path', 'path'], options, m),
  };
}

function commandStep(
  call: StepCallInput,
  view: CommandView,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const description = str(args.description);
  const blocks: Block[] = [];
  if (description || view.command.includes('\n')) blocks.push({ t: 'code', text: view.command });
  if (view.output) blocks.push({ t: 'output', text: view.output });
  return {
    summary: [description ? { t: 'text', text: description } : { t: 'mono', text: firstLine(view.command) }],
    duration: durationText(call.durationMs ?? view.durationMs, m),
    blocks,
    detail: callDetail(call, {}, [], options, m),
  };
}

function scriptStep(
  call: StepCallInput,
  view: ScriptView,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const summary: SummaryPart[] = [
    view.subcalls.length > 0
      ? {
          t: 'text',
          text: m({
            key: view.settled ? 'sessionReading.toolParallelCalls' : 'sessionReading.toolSubcalls',
            params: { n: view.subcalls.length },
          }),
        }
      : { t: 'mono', text: firstLine(view.source) },
  ];
  const blocks: Block[] =
    view.subcalls.length > 0
      ? [
          {
            t: 'subcalls',
            items: view.subcalls.map((sub) => {
              const action = subcallAction(sub);
              const label =
                action === 'command'
                  ? m({ key: 'sessionReading.stepCommand', params: {} })
                  : action === 'read'
                    ? m({ key: 'sessionReading.toolActionRead', params: {} })
                    : action === 'search'
                      ? m({ key: 'sessionReading.stepSearch', params: {} })
                      : action === 'write'
                        ? m({ key: 'sessionReading.toolActionWrite', params: {} })
                        : null;
              const failed = sub.status === 'failure';
              const result =
                sub.exitCode !== null
                  ? m({ key: 'sessionReading.toolExit', params: { code: String(sub.exitCode) } })
                  : failed
                    ? m({ key: 'sessionReading.failure', params: {} })
                    : action === 'read' && sub.text
                      ? m({ key: 'sessionReading.stepLines', params: { n: lineCount(sub.text) } })
                      : action === 'search' && sub.text
                        ? m({
                            key: 'sessionReading.stepMatches',
                            params: { n: sub.text.split('\n').filter((line) => line.trim()).length },
                          })
                        : '';
              return {
                action: label ?? subcallToolName(sub),
                object: sub.object,
                result,
                failed,
              };
            }),
          },
        ]
      : [{ t: 'tool', view }];
  if (view.subcalls.length > 0 && view.output) blocks.push({ t: 'output', text: view.output });
  return { summary, blocks, detail: callDetail(call, call.arguments, [], options, m) };
}

function enumOf(value: unknown, options: FlattenOptions): string | null {
  const text = str(value);
  return text ? (options.enumText(text) ?? text) : null;
}

function lessonStep(call: StepCallInput, m: MessageRenderer, options: FlattenOptions): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const delivery = record(parseJsonContainer(args.delivery));
  const kind = enumOf(delivery?.kind, options);
  const summaryText = str(delivery?.summary) ?? str(args.title) ?? str(args.topic);
  const joined = [kind, summaryText]
    .filter((part): part is string => part !== null)
    .join(m({ key: 'sessionTurns.usage.clauseSeparator', params: {} }));
  const blocks: Block[] = [];
  const text = str(args.text);
  if (text) blocks.push({ t: 'reading', text, markdown: true });
  const concepts = conceptList(args.related_concepts);
  if (concepts.length > 0) {
    blocks.push({
      t: 'tags',
      label: m({ key: 'sessionReading.stepFieldRelated', params: {} }),
      items: concepts.slice(0, 8),
      total: concepts.length,
    });
  }
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  return {
    summary: [{ t: 'text', text: joined || m({ key: 'sessionReading.stepSendCourse', params: {} }) }],
    blocks,
    detail: callDetail(call, call.arguments, ['text', 'related_concepts'], options, m),
  };
}

function conceptList(value: unknown): string[] {
  const parsed = parseJsonContainer(value);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item !== '') : [];
}

function learningStep(call: StepCallInput, m: MessageRenderer, options: FlattenOptions): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const concept = str(args.concept_id);
  const move = enumOf(args.move, options);
  const separator = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
  const patch = record(parseJsonContainer(args.frontier_patch)) ?? {};
  const rows: ValueRow[] = [];
  const answer = str(args.response);
  if (answer) rows.push(textRow(m({ key: 'sessionReading.stepFieldLearnerAnswer', params: {} }), answer));
  const question = str(patch.active_question);
  if (question) rows.push(textRow(m({ key: 'sessionReading.stepFieldCurrentQuestion', params: {} }), question));
  const next = conceptList(patch.next_move_candidates).map((item) => enumOf(item, options) ?? item);
  if (next.length > 0) rows.push(tagsRow(m({ key: 'sessionReading.stepFieldNextMoves', params: {} }), next));
  const blocks: Block[] = rows.length > 0 ? [{ t: 'rows', rows }] : [];
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  return {
    summary: [{ t: 'text', text: [concept, move].filter((part): part is string => part !== null).join(separator) }],
    blocks,
    detail: callDetail(call, call.arguments, ['concept_id', 'move', 'response'], options, m),
  };
}

function courseStep(call: StepCallInput, m: MessageRenderer, options: FlattenOptions): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const version = num(args.expected_course_version);
  const action = str(args.action);
  const rows: ValueRow[] = [];
  const reason = str(args.reason);
  if (reason) rows.push(textRow(m({ key: 'sessionReading.stepFieldReason', params: {} }), reason));
  const change = str(args.revision_summary);
  if (change) rows.push(textRow(m({ key: 'sessionReading.stepFieldChange', params: {} }), change));
  const prefs = parseJsonContainer(args.learning_preferences);
  if (Array.isArray(prefs) && prefs.length > 0) {
    rows.push(
      textRow(
        m({ key: 'sessionReading.stepFieldPrefs', params: {} }),
        m({ key: 'sessionReading.stepItemCount', params: { n: prefs.length } }),
      ),
    );
  }
  const blocks: Block[] = rows.length > 0 ? [{ t: 'rows', rows }] : [];
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  return {
    summary: [
      {
        t: 'text',
        text:
          action === 'revise' && version !== null
            ? m({ key: 'sessionReading.stepReviseVersion', params: { n: version } })
            : (action ?? ''),
      },
    ],
    blocks,
    detail: callDetail(
      call,
      call.arguments,
      ['action', 'reason', 'revision_summary', 'learning_preferences'],
      options,
      m,
    ),
  };
}

function widgetStep(
  call: StepCallInput,
  base: string,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const title = str(args.title) ?? str(args.description) ?? str(args.topic) ?? base;
  const output = resultText(call.result) ?? '';
  const id =
    /\bwidget_[0-9a-f]+\b/i.exec(output)?.[0] ?? /\bwidget_[0-9a-f]+\b/i.exec(str(args.widgetId) ?? '')?.[0] ?? null;
  const publication =
    str(args.publicationId) ?? /\bpublication(?:[ _-]?id)?\s*[:=]\s*#?([A-Za-z0-9_-]+)/i.exec(output)?.[1] ?? null;
  const description = str(args.description);
  const blocks: Block[] = [];
  if (call.status !== 'failure' && (id || description)) blocks.push({ t: 'widget', description, id, publication });
  const error = failureText(call);
  if (error) blocks.push({ t: 'error', text: error });
  const detail = callDetail(call, call.arguments, ['title'], options, m);
  if (id) detail.ids.push(id);
  if (/draft complete/i.test(output)) {
    const label = m({ key: 'sessionReading.stepFieldResult', params: {} });
    const done = m({ key: 'sessionReading.stepDraftDone', params: {} });
    detail.rows = detail.rows.filter((row) => row.label !== label);
    detail.rows.push({ path: [label], label, text: done, raw: null, list: null, kind: 'text' });
  }
  return { summary: [{ t: 'text', text: title }], blocks, detail };
}

function messageStep(
  call: StepCallInput,
  base: string,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const args = argsOf(call.arguments);
  const text = str(args.text) ?? str(args.message);
  const blocks: Block[] = [];
  const error = failureText(call);
  const inline = text !== null && text.length <= 80 && !text.includes('\n');
  if (text && !inline) blocks.push({ t: 'reading', text, markdown: true });
  if (error) blocks.push({ t: 'error', text: error });
  const path = str(args.path) ?? str(args.file_path);
  const summary: SummaryPart[] =
    base === 'send_file' && path
      ? [
          { t: 'mono', text: shortPath(path).split('/').pop() ?? path },
          ...(inline && text ? [{ t: 'text' as const, text }] : []),
        ]
      : [
          {
            t: 'text',
            text:
              inline && text
                ? m({ key: 'sessionReading.stepSentTo', params: { to: str(args.to) ?? '', text } })
                : str(args.to)
                  ? m({ key: 'sessionReading.stepSentToOnly', params: { to: str(args.to) ?? '' } })
                  : '',
          },
        ];
  return {
    summary,
    blocks,
    detail: callDetail(call, call.arguments, ['text', 'message', 'to', 'path', 'file_path'], options, m),
  };
}

function genericStep(
  call: StepCallInput,
  view: ToolView,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const name = view.kind === 'mcp' ? view.tool : call.name;
  const args = view.kind === 'mcp' || view.kind === 'unknown' ? view.arguments : call.arguments;
  const unwrapped = readableResult(call.result);
  const result = view.kind === 'mcp' || view.kind === 'unknown' ? withoutProtocol(unwrapped) : null;
  const { rows: argRows, ids } = flattenWithIds(args, options);
  const fitsInRow =
    argRows.length > 0 && argRows.length <= 2 && argRows.every((row) => row.kind === 'text' && row.text.length <= 40);
  const failed = call.status === 'failure';
  const hasResult = result !== null && result !== undefined && result !== '';
  const inline = hasResult && !failed ? inlineResult(result, options) : null;
  const resultRows = hasResult && !failed && !inline ? flattenWithIds(result, options) : null;
  const hasResultRows = resultRows !== null && resultRows.rows.length > 0;
  const fits = fitsInRow && !hasResultRows;
  const summary: SummaryPart[] = [{ t: 'mono', text: name }];
  if (fits) {
    summary.push({
      t: 'mono',
      muted: true,
      text: argRows.map((row) => (row.path.length > 0 ? `${row.path.join('.')}=${row.text}` : row.text)).join(' '),
    });
  }
  if (inline) summary.push({ t: 'text', text: inline.text });
  const blocks: Block[] = [];
  if (argRows.length > 0 && !fits) blocks.push({ t: 'rows', rows: argRows });
  if (resultRows && hasResultRows) {
    const only = resultRows.rows.length === 1 ? resultRows.rows[0] : null;
    if (only && (only.kind === 'table' || only.kind === 'list' || only.kind === 'tags')) {
      only.path = [];
      only.label = '';
    }
    blocks.push({
      t: 'rows',
      rows: resultRows.rows,
      caption: m({ key: 'sessionTurns.process.returned', params: {} }),
    });
    ids.push(...resultRows.ids);
  }
  const detail = callDetail(call, {}, [], options, m, true);
  detail.ids.push(...ids);
  const bodyClamped = typeof result === 'string' && (result.length > 1200 || result.split('\n').length > 6);
  if (typeof result === 'string' && result.trim() !== '' && result !== call.result && bodyClamped) {
    const label = m({ key: 'sessionReading.stepFieldResult', params: {} });
    detail.rows.push(
      result.length > 2000
        ? { ...textRow(label, options.chars(result.length), 'chars'), chars: { n: result.length, full: result } }
        : textRow(label, result),
    );
  }
  return { summary, blocks, detail };
}

const QUERY_TOOLS = new Set(['chronicle_query']);
const WRITE_TOOLS = new Set(['chronicle_write']);
const LESSON_TOOLS = new Set(['deliver_learning_turn']);
const LEARNING_TOOLS = new Set(['record_learning_event']);
const COURSE_TOOLS = new Set(['update_learning_course']);
const WIDGET_TOOLS = new Set(['widgetRenderer', 'choose_widget_direction', 'publish_reviewed_widget']);
const MESSAGE_TOOLS = new Set(['send_message', 'send_file']);
const READ_TOOLS = new Set(['Read']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch']);

function modelOf(
  type: string,
  icon: LucideIcon,
  label: string,
  call: StepCallInput,
  part: Partial<StepModel>,
): StepModel {
  return {
    type,
    icon,
    label,
    summary: part.summary ?? [],
    actor: part.actor ?? null,
    duration: part.duration ?? '',
    status: call.status,
    blocks: part.blocks ?? [],
    detail: part.detail ?? emptyDetail(),
    raw: raw(call),
  };
}

export function callStep(call: StepCallInput, m: MessageRenderer): StepModel {
  const options = flattenOptionsFor(m);
  const base = baseName(call.name, call.mcp);
  const view = toolView({
    name: call.name,
    arguments: call.arguments,
    result: call.result,
    status: call.status,
    durationMs: call.durationMs,
    mcp: call.mcp,
  });
  const duration = durationText(call.durationMs, m);
  const L = (key: string) => m({ key, params: {} } as never);
  let known: StepModel | null = null;
  if (view.kind === 'command') {
    known = modelOf('command', Terminal, L('sessionReading.stepCommand'), call, commandStep(call, view, m, options));
  } else if (view.kind === 'script') {
    known = modelOf('script', Code, L('sessionReading.toolActionScript'), call, scriptStep(call, view, m, options));
  } else if (view.kind === 'patch') {
    known = modelOf('edit', PenLine, L('sessionReading.stepEditFile'), call, patchStep(call, view, m, options));
  } else if (QUERY_TOOLS.has(base)) {
    known = modelOf(
      'chronicle-query',
      Database,
      L('sessionReading.stepQueryChronicle'),
      call,
      queryStep(call, m, options),
    );
  } else if (WRITE_TOOLS.has(base)) {
    known = modelOf(
      'chronicle-write',
      BookPlus,
      L('sessionReading.stepWriteChronicle'),
      call,
      writeStep(call, m, options),
    );
  } else if (LESSON_TOOLS.has(base)) {
    known = modelOf('lesson', Send, L('sessionReading.stepSendCourse'), call, lessonStep(call, m, options));
  } else if (LEARNING_TOOLS.has(base)) {
    known = modelOf(
      'learning',
      GraduationCap,
      L('sessionReading.stepRecordLearning'),
      call,
      learningStep(call, m, options),
    );
  } else if (COURSE_TOOLS.has(base)) {
    known = modelOf('course', GraduationCap, L('sessionReading.stepUpdateCourse'), call, courseStep(call, m, options));
  } else if (WIDGET_TOOLS.has(base)) {
    known = modelOf(
      'widget',
      ChartColumn,
      L('sessionReading.stepRenderChart'),
      call,
      widgetStep(call, base, m, options),
    );
  } else if (MESSAGE_TOOLS.has(base)) {
    known = modelOf(
      'message',
      Send,
      L(base === 'send_file' ? 'sessionReading.stepSendFile' : 'sessionReading.stepSendMessage'),
      call,
      messageStep(call, base, m, options),
    );
  } else if (READ_TOOLS.has(base)) {
    const part = readStep(call, m, options);
    if (part) known = modelOf('read', FileText, L('sessionReading.stepReadFile'), call, part);
  } else if (EDIT_TOOLS.has(base)) {
    const part = editStep(call, base, view, m, options);
    if (part) known = modelOf('edit', PenLine, L('sessionReading.stepEditFile'), call, part);
  }
  if (known) return { ...known, duration: known.duration || duration };
  return modelOf('tool', Plug, L('sessionReading.stepOtherTool'), call, {
    ...genericStep(call, view, m, options),
    duration,
  });
}

export function isUsageRow(row: DrawerOutboundMsg): boolean {
  if (row.kind === 'usage_record') return true;
  if (row.kind !== 'chronicle_command') return false;
  const content = record(parseContent(row.content));
  return content?.op === 'record-usage';
}

function parseContent(content: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

function sourceMessageIds(value: unknown): string[] {
  const parsed = parseJsonContainer(value);
  const items = Array.isArray(parsed) ? parsed : parsed === null || parsed === undefined ? [] : [parsed];
  return items
    .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
    .map((item) => {
      const parts = String(item).split(':');
      const message = parts.length === 1 ? parts[0] : parts[1];
      return /^\d+$/.test(message) ? message : null;
    })
    .filter((id): id is string => id !== null);
}

function fragmentStep(
  content: Record<string, unknown>,
  m: MessageRenderer,
  options: FlattenOptions,
): Partial<StepModel> {
  const argv = Array.isArray(content.argv) ? content.argv : [];
  const rawText = str(argv[0]);
  const date = str(argv[2]);
  const flag = enumOf(argv[3], options);
  const ids = sourceMessageIds(argv[1]);
  const separator = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
  const blocks: Block[] = [];
  if (rawText) blocks.push({ t: 'reading', text: rawText, markdown: false });
  if (ids.length > 0) {
    blocks.push({
      t: 'source',
      label: m({ key: 'sessionReading.stepSource', params: {} }),
      items: [...ids.map((id) => m({ key: 'sessionReading.stepMessageRef', params: { id } })), ...(flag ? [flag] : [])],
    });
  }
  const { rows, ids: hidden } = flattenWithIds(content, options);
  return {
    summary: [{ t: 'text', text: [date, flag].filter((part): part is string => part !== null).join(separator) }],
    actor: str(content.actor),
    blocks,
    detail: { rows, ids: hidden },
  };
}

function traceStep(content: Record<string, unknown>, m: MessageRenderer, options: FlattenOptions): Partial<StepModel> {
  const argv = Array.isArray(content.argv) ? content.argv : [];
  const trace = argsOf(argv[1]);
  const separator = m({ key: 'sessionTurns.usage.clauseSeparator', params: {} });
  const parts: Extract<SummaryPart, { t: 'text' | 'tone' }>[] = [];
  const outcome = str(trace.outcome);
  if (outcome) {
    const word = enumOf(outcome, options) ?? outcome;
    parts.push(outcome === 'completed' ? { t: 'text', text: word } : { t: 'tone', tone: 'danger', text: word });
  }
  const model = str(trace.model_id);
  if (model) parts.push({ t: 'text', text: model });
  const calls = parseJsonContainer(trace.tool_calls);
  if (Array.isArray(calls))
    parts.push({ t: 'text', text: m({ key: 'sessionReading.stepToolsCount', params: { n: calls.length } }) });
  const latency = num(trace.latency_ms);
  if (latency !== null) {
    parts.push({
      t: 'text',
      text: m({ key: 'sessionReading.stepElapsed', params: { value: durationText(latency, m) } }),
    });
  }
  const cost = num(trace.cost_usd);
  if (cost !== null) {
    const value = formatCost(cost).slice(1);
    parts.push({
      t: 'text',
      text: m({
        key: trace.cost_estimated === true ? 'sessionReading.costAbout' : 'sessionReading.costExact',
        params: { value },
      }),
    });
  }
  const failed = outcome !== null && outcome !== 'completed';
  const [head, ...rest] = parts;
  const tail = rest.map((part) => part.text).join(separator);
  const joined: SummaryPart[] = !head
    ? []
    : failed
      ? [head, ...(tail ? [{ t: 'text' as const, text: tail }] : [])]
      : [{ t: 'text' as const, text: [head.text, tail].filter(Boolean).join(separator) }];
  const { rows, ids } = flattenWithIds(content, options);
  return { summary: joined, actor: null, blocks: [], detail: { rows, ids } };
}

export function internalStep(row: DrawerOutboundMsg, m: MessageRenderer): StepModel | null {
  if (isUsageRow(row)) return null;
  const options = flattenOptionsFor(m);
  const parsed = parseContent(row.content);
  const content = record(parsed);
  const op = typeof content?.op === 'string' ? content.op : null;
  const base: StepModel = {
    type: 'internal',
    icon: Send,
    label: row.kind,
    summary: [],
    actor: null,
    duration: '',
    status: null,
    blocks: [],
    detail: emptyDetail(),
    raw: parsed,
  };
  if (content && op === 'complete-trace') {
    return {
      ...base,
      ...traceStep(content, m, options),
      type: 'complete-trace',
      icon: CircleCheck,
      label: m({ key: 'sessionReading.completeTrace', params: {} }),
    };
  }
  if (content && (op === 'add-fragment-if-new' || op === 'add-fragment')) {
    return {
      ...base,
      ...fragmentStep(content, m, options),
      type: 'fragment',
      icon: Inbox,
      label: m({ key: 'sessionReading.addFragment', params: {} }),
    };
  }
  const { rows, ids } = flattenWithIds(parsed, options);
  const label =
    op !== null
      ? opLabel(op, m)
      : row.kind === 'chat' || row.kind === 'chat-sdk'
        ? m({ key: 'sessionReading.structuredMessage', params: {} })
        : kindLabel(row.kind, m);
  return {
    ...base,
    label,
    summary: rowDoing(content, m),
    actor: str(content?.actor),
    blocks: rows.length > 0 ? [{ t: 'rows', rows }] : [],
    detail: { rows: [], ids },
  };
}

function rowDoing(content: Record<string, unknown> | null, m: MessageRenderer): SummaryPart[] {
  const type = str(content?.type);
  const known: Record<string, string> = {
    record_learning_event: m({ key: 'sessionReading.stepDoesRecordLearningEvent', params: {} }),
    update_learning_course: m({ key: 'sessionReading.stepDoesUpdateLearningCourse', params: {} }),
    update_learning_state: m({ key: 'sessionReading.stepDoesUpdateLearningState', params: {} }),
  };
  const text = (type ? (known[type] ?? type.replaceAll('_', ' ')) : null) ?? str(content?.title);
  return text ? [{ t: 'text', muted: true, text }] : [];
}

function kindLabel(kind: string, m: MessageRenderer): string {
  if (kind === 'learning_command') return m({ key: 'sessionReading.stepKindLearningCommand', params: {} });
  if (kind === 'widget_attachment') return m({ key: 'sessionReading.stepKindWidgetAttachment', params: {} });
  return kind.replaceAll('_', ' ').replaceAll('-', ' ');
}

function opLabel(op: string, m: MessageRenderer): string {
  const known: Record<string, string> = {
    'add-event': m({ key: 'sessionReading.addEvent', params: {} }),
    'add-observation': m({ key: 'sessionReading.addObservation', params: {} }),
    'link-entities': m({ key: 'sessionReading.linkEntities', params: {} }),
  };
  return Object.hasOwn(known, op) ? known[op] : op;
}
