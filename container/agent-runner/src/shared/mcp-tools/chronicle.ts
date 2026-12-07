import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { chronicleBaseUrl, postJson } from './host-fetch.js';
import { registerModuleTools } from './server.js';
import { defineTool, err, ok, type McpToolDefinition } from './types.js';

type QueryTable = { columns?: string[]; rows?: Array<Record<string, unknown>> };
type MultiSection = { sections?: Array<{ heading?: string; table?: QueryTable }> };
type ChronicleHttpResult =
  { ok: true; payload: unknown; durationMs?: number } | { ok: false; error: string; code: string };

function renderTable(table: QueryTable): string {
  let cols = table.columns ?? [];
  const rows = table.rows ?? [];
  if (cols.length === 0 && rows.length > 0) cols = Object.keys(rows[0]);
  if (cols.length === 0) return '';
  const widths = cols.map((c) => c.length);
  const strRows = rows.map((row) =>
    cols.map((c, i) => {
      const v = row[c];
      const s = v === null || v === undefined ? '' : String(v).replace(/\r\n|\r|\n/g, '↵');
      if (s.length > widths[i]) widths[i] = s.length;
      return s;
    }),
  );
  const pad = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - s.length));
  const lines = [
    cols.map((c, i) => pad(c, widths[i])).join('  '),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...strRows.map((vals) => vals.map((v, i) => pad(v, widths[i])).join('  ')),
  ];
  return lines.join('\n');
}

export function renderChroniclePayload(payload: unknown): string {
  if (payload && typeof payload === 'object' && Array.isArray((payload as MultiSection).sections)) {
    const sections = (payload as MultiSection).sections ?? [];
    if (sections.length === 0) return '(no results)';
    return sections.map((s) => `=== ${s.heading ?? ''} ===\n${renderTable(s.table ?? {})}`).join('\n\n');
  }
  if (payload && typeof payload === 'object' && Array.isArray((payload as QueryTable).rows)) {
    const table = payload as QueryTable;
    if ((table.rows ?? []).length === 0) return '(no results)';
    return renderTable(table) || '(no results)';
  }
  return JSON.stringify(payload, null, 2);
}

export function normalizeChronicleArgv(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.every((a) => typeof a === 'string') ? (value as string[]) : null;
  if (typeof value !== 'string') return null;

  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((a) => typeof a === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

function queryFailureHint(op: string, error: string): string {
  if (
    op === 'query-sql' &&
    /no such (?:column|table)|ambiguous column|syntax error|more than one statement|order by term/i.test(error)
  ) {
    return ' Call chronicle_query(op="schema") to read the live tables and columns before retrying query-sql.';
  }
  return '';
}

export function formatChronicleQueryFailure(op: string, error: string, code: string): string {
  return `chronicle query failed: ${error}.${queryFailureHint(op, error)} (${code})`;
}

function repairStringArgv(args: Record<string, unknown>): Record<string, unknown> {
  if (typeof args.argv !== 'string') return args;
  const argv = normalizeChronicleArgv(args.argv);
  return argv === null ? args : { ...args, argv };
}

export function repairWriteArgs(args: Record<string, unknown>): Record<string, unknown> {
  const repaired = repairStringArgv(args);
  if (typeof repaired.fields !== 'string') return repaired;
  try {
    const parsed: unknown = JSON.parse(repaired.fields);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ...repaired, fields: parsed }
      : repaired;
  } catch {
    return repaired;
  }
}

const chronicleQueryInput = z.object({
  op: z.string().describe('The query op, e.g. view-profile, view-timeline, view-occurrence, query-statements, search.'),
  argv: z
    .array(z.string())
    .optional()
    .describe('Positional/flag args for the op, e.g. ["--since","2026-05-01","--until","2026-05-31"].'),
});

const chronicleWriteInput = z.object({
  op: z.string().describe('The write op, e.g. add-statements, add-occurrence, assign-occurrence, retract-statement.'),
  fields: z
    .looseObject({})
    .optional()
    .describe(
      'Named arguments for the op, e.g. statements/rationale, title/date/statement_ids/reason, id/reason. Preferred over argv.',
    ),
  argv: z
    .array(z.string())
    .optional()
    .describe('Legacy positional args. Use fields instead; a shifted or over-long argv is rejected.'),
  actor: z
    .string()
    .optional()
    .describe(
      "Optional; may be omitted. audit_log is always signed by the host with your agent group's name " +
        '(对话官, 编纂官, 审计官 or 核查官; other groups use their group id). A different name here does not ' +
        "change that: the write still goes ahead under the host's name and the mismatch is flagged.",
    ),
});

export type ChronicleWriteArgs = z.infer<typeof chronicleWriteInput>;

async function handleChronicleQuery(args: z.infer<typeof chronicleQueryInput>): Promise<CallToolResult> {
  if (args.op.length === 0) {
    return err('op is required (e.g. view-profile, view-timeline, query-statements, search, view-day)');
  }
  const argv = args.argv ?? [];

  let result: ChronicleHttpResult;
  try {
    const bearer = process.env.NANOCLAW_CHRONICLE_BEARER;
    const headers: Record<string, string> = bearer ? { authorization: `Bearer ${bearer}` } : {};
    result = (await postJson(chronicleBaseUrl(), '/query', { op: args.op, argv }, headers)) as ChronicleHttpResult;
  } catch (e) {
    return err(`chronicle backend unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!result || typeof result !== 'object' || !('ok' in result)) {
    return err('chronicle backend returned a malformed response');
  }
  if (!result.ok) {
    return err(formatChronicleQueryFailure(args.op, result.error, result.code));
  }
  return ok(renderChroniclePayload(result.payload));
}

type ChronicleWriteResult =
  { ok: true; stdout: string; durationMs?: number } | { ok: false; error: string; code: string };

export function normalizeChronicleWriteArgv(
  args: ChronicleWriteArgs,
): { argv: string[] } | { fields: Record<string, unknown> } | { error: string } {
  if (args.fields !== undefined) {
    if (args.argv !== undefined && args.argv.length !== 0) {
      return { error: 'provide fields or argv, not both' };
    }
    if (!args.fields || typeof args.fields !== 'object' || Array.isArray(args.fields)) {
      return {
        error: 'fields must be a JSON object keyed by field name, e.g. {"id": 12, "field": "summary", "value": "..."}',
      };
    }
    return { fields: args.fields };
  }
  const argv = normalizeChronicleArgv(args.argv);
  return argv === null ? { error: 'argv must be an array of strings' } : { argv };
}

async function handleChronicleWrite(args: ChronicleWriteArgs): Promise<CallToolResult> {
  if (args.op.length === 0) {
    return err('op is required (e.g. add-statements, add-occurrence, assign-occurrence, retract-statement)');
  }
  const normalized = normalizeChronicleWriteArgv(args);
  if ('error' in normalized) return err(normalized.error);
  const actor = args.actor ? args.actor : undefined;

  const bearer = process.env.NANOCLAW_CHRONICLE_BEARER;
  const headers: Record<string, string> = bearer ? { authorization: `Bearer ${bearer}` } : {};

  let result: ChronicleWriteResult;
  try {
    result = (await postJson(
      chronicleBaseUrl(),
      '/write',
      { op: args.op, ...normalized, actor },
      headers,
    )) as ChronicleWriteResult;
  } catch (e) {
    return err(`chronicle backend unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!result || typeof result !== 'object' || !('ok' in result)) {
    return err('chronicle backend returned a malformed response');
  }
  if (!result.ok) {
    return err(`chronicle write failed: ${result.error} (${result.code})`);
  }
  return ok(result.stdout || 'ok');
}

export const chronicleQuery = defineTool({
  name: 'chronicle_query',
  description:
    'Read-only query of the personal chronicle (statements, people, places, occurrences and source fragments). ' +
    'Runs an in-process host query and returns rendered tables. Common ops: ' +
    '`view-profile` (argv: [JSON with entity_id and optional as_of]); `view-timeline` (JSON with from/to/entity_id/as_of); ' +
    '`view-occurrence` (JSON with occurrence_id); `view-day` (JSON with date); `view-fragment` (JSON with fragment_id); ' +
    '`search` (argv: [keyword]); `query-statements` (JSON filters including subject_id/fragment_id/as_of); ' +
    '`list-statements` (JSON filters with limit/offset); `query-fragment-batches` (argv: [minutes]); ' +
    '`query-clarification-requests` (argv: [open|asked|due] [limit]). Unsure what tables/columns exist? ' +
    'Call `schema` (no argv) FIRST — it lists current tables and columns, excluding retired fact tables, ' +
    'so you never have to guess a name and hit "no such column"/"no such table". For analytical reads with no ' +
    'dedicated op (multi-table JOINs, GROUP BY, dedup/co-occurrence detection), use ' +
    '`query-sql` with a single read-only SELECT/WITH statement: argv: ["SELECT ... FROM statements ..."]. ' +
    'Answer ONLY from the returned rows; if nothing is returned, say so — never invent records.',
  input: chronicleQueryInput,
  prepare: repairStringArgv,
  handler: (args) => handleChronicleQuery(args),
});

export const chronicleWrite = defineTool({
  name: 'chronicle_write',
  description:
    'Write to the personal chronicle (synchronous — the change is committed before this returns, so you may read it back in the same turn). ' +
    "The host signs every write with your agent group's name; `actor` is optional and never changes that signature. Pass arguments BY NAME in `fields`, e.g. " +
    'op="add-statements", fields={"statements":[{"fragment_id":1,"subject_id":1,"holder_id":1,"kind":"fact","excerpt":"verbatim source","content":"supported claim"}],"rationale":"..."}; ' +
    'op="add-occurrence", fields={"title":"...","date":"2026-09-25","statement_ids":[1,2],"reason":"..."}. ' +
    'Omit fields you do not have. Arrays/objects may be passed as JSON values. ' +
    'Statement kind is fact|happened|view|plan; valid_from/valid_to use YYYY, YYYY-MM or YYYY-MM-DD. ' +
    'When the words say a state had already ended (broke up, divorced, left a job, moved away) but not when, set "ended": true and leave valid_to empty; keep vague wording in time_text, never put the conversation date in valid_to, and do not ask the user when it ended. A known end still goes in valid_to and may be combined with ended; an ended statement counts as over from the day it was said even when valid_to is only a year. ' +
    'Date attribute values use the same formats; a birth_date known only by month and day is --MM-DD (12月24日 → "--12-24"). ' +
    'holder_id records whose claim it is; unknown stays unknown. corrects points to corrected statement ids; retract-statement removes an extraction error with a reason. ' +
    'A rejected write names the field and the accepted values — fix that field and retry. ' +
    'Positional `argv` is a legacy path: surplus or misplaced values are rejected. ' +
    'The host allows each agent group only the ops it is granted; a refused op names the reason.',
  input: chronicleWriteInput,
  prepare: repairWriteArgs,
  handler: (args) => handleChronicleWrite(args),
});

export const chronicleTools: McpToolDefinition[] = [chronicleQuery, chronicleWrite];

export function chronicleToolsForEnv(env: NodeJS.ProcessEnv): McpToolDefinition[] {
  return env.NANOCLAW_HOST_CHRONICLE_URL ? chronicleTools : [];
}

registerModuleTools(
  'chronicle',
  'chronicle',
  chronicleToolsForEnv(process.env),
  chronicleTools.map((tool) => tool.tool.name),
);
