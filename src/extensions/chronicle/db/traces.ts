import { capUtf8 } from '../../../shared/util/text.js';
import { getReadonlyDb, getWritableDb } from './connection.js';
import { ChronicleInvalidInputError, nowIso } from './helpers.js';
import type { QueryTable } from './types.js';

export interface InsertTraceInput {
  turnId: string;
  sessionId: string;
  actor: string;
  createdAt: string;
  messageIdIn?: string | null;
  groundingQuery?: string;
  groundingEntityIds?: string;
  groundingPayload?: string;
  groundingPayloadBytes?: number;
  rawPrompt?: string;
}

export function insertTrace(input: InsertTraceInput): { message: string } {
  if (!input.turnId) throw new Error('insert-trace payload missing required key: turn_id');
  if (!input.sessionId) throw new Error('insert-trace payload missing required key: session_id');
  if (!input.actor) throw new Error('insert-trace payload missing required key: actor');
  if (!input.createdAt) throw new Error('insert-trace payload missing required key: created_at');

  const db = getWritableDb();
  // better-sqlite3 11.x: when SQL uses `$name` placeholders, the binding
  // object keys must be the bare name without the `$` prefix (the engine
  // strips the prefix during prepare and matches against bare keys).
  db.prepare(
    `INSERT INTO agent_traces
       (turn_id, session_id, message_id_in, actor, created_at, outcome,
        grounding_query, grounding_entity_ids, grounding_payload,
        grounding_payload_bytes, raw_prompt)
     VALUES ($turnId, $sessionId, $messageIdIn, $actor, $createdAt, 'in_flight',
             $groundingQuery, $groundingEntityIds, $groundingPayload,
             $groundingPayloadBytes, $rawPrompt)`,
  ).run({
    turnId: input.turnId,
    sessionId: input.sessionId,
    messageIdIn: input.messageIdIn ?? null,
    actor: input.actor,
    createdAt: input.createdAt,
    groundingQuery: input.groundingQuery ?? '',
    groundingEntityIds: input.groundingEntityIds ?? '[]',
    groundingPayload: input.groundingPayload ?? '',
    groundingPayloadBytes: input.groundingPayloadBytes ?? 0,
    rawPrompt: input.rawPrompt ?? '',
  });

  return { message: `Trace inserted (turn_id=${input.turnId}, outcome=in_flight)` };
}

export interface CompleteTraceInput {
  turnId: string;
  sessionId?: string;
  completedAt?: string;
  outcome?: 'completed' | 'error' | 'timeout';
  errorMessage?: string | null;
  modelId?: string | null;
  rawPrompt?: string | null;
  rawResponse?: string | null;
  toolCalls?: string | null;
  sdkEvents?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costUsd?: number | null;
  usageJson?: string | null;
  latencyMs?: number | null;
  messageIdOut?: string | null;
}

const COMPLETE_TRACE_FIELDS: Array<{ col: string; key: keyof CompleteTraceInput }> = [
  { col: 'completed_at', key: 'completedAt' },
  { col: 'outcome', key: 'outcome' },
  { col: 'error_message', key: 'errorMessage' },
  { col: 'model_id', key: 'modelId' },
  { col: 'raw_prompt', key: 'rawPrompt' },
  { col: 'raw_response', key: 'rawResponse' },
  { col: 'tool_calls', key: 'toolCalls' },
  { col: 'sdk_events', key: 'sdkEvents' },
  { col: 'tokens_in', key: 'tokensIn' },
  { col: 'tokens_out', key: 'tokensOut' },
  { col: 'cost_usd', key: 'costUsd' },
  { col: 'usage_json', key: 'usageJson' },
  { col: 'latency_ms', key: 'latencyMs' },
  { col: 'message_id_out', key: 'messageIdOut' },
];

export function completeTrace(input: CompleteTraceInput): { message: string } {
  if (!input.turnId) throw new Error('complete-trace requires turn_id');

  const setFragments: string[] = [];
  const params: Record<string, unknown> = { turnId: input.turnId };
  for (const { col, key } of COMPLETE_TRACE_FIELDS) {
    if (input[key] !== undefined) {
      setFragments.push(`${col} = $${key}`);
      params[key] = input[key] as unknown;
    }
  }
  if (setFragments.length === 0) throw new Error('complete-trace: empty payload');

  let where = 'turn_id = $turnId';
  if (input.sessionId !== undefined) {
    where += ' AND session_id = $sessionId';
    params.sessionId = input.sessionId;
  }
  const db = getWritableDb();
  const info = db.prepare(`UPDATE agent_traces SET ${setFragments.join(', ')} WHERE ${where}`).run(params);

  if (info.changes === 0) {
    const scope = input.sessionId === undefined ? '' : ` in session ${input.sessionId}`;
    throw new Error(`complete-trace: no row with turn_id=${input.turnId}${scope}`);
  }
  return { message: `Trace updated (turn_id=${input.turnId})` };
}

let readTraceTimeoutSetting: () => string | undefined = () => undefined;

export function setTraceTimeoutSetting(read: () => string | undefined): void {
  readTraceTimeoutSetting = read;
}

export function sweepTraces(opts: { timeoutMinutes?: number } = {}): { message: string; flipped: number } {
  const envVal = readTraceTimeoutSetting();
  const parsedEnv = envVal !== undefined && envVal !== '' ? Number(envVal) : NaN;
  const minutes = opts.timeoutMinutes ?? (Number.isFinite(parsedEnv) ? parsedEnv : 15);

  const db = getWritableDb();
  const now = nowIso();
  const info = db
    .prepare(
      `UPDATE agent_traces
         SET outcome = 'timeout',
             completed_at = $now,
             error_message = COALESCE(error_message, 'no runner update within timeout window')
       WHERE outcome = 'in_flight'
         AND datetime(created_at, '+' || $minutes || ' minutes') < datetime('now')`,
    )
    .run({ now, minutes });

  return { message: `Swept ${info.changes} stale trace(s)`, flipped: info.changes };
}

export interface QueryTracesInput {
  session?: string;
  actor?: string;
  outcome?: string;
  since?: string;
  limit?: number;
}

export function queryTraces(input: QueryTracesInput): QueryTable {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (input.session) {
    where.push('session_id = $session');
    params.session = input.session;
  }
  if (input.actor) {
    where.push('actor = $actor');
    params.actor = input.actor;
  }
  if (input.outcome) {
    where.push('outcome = $outcome');
    params.outcome = input.outcome;
  }
  if (input.since) {
    where.push('created_at >= $since');
    params.since = input.since;
  }
  const limit = input.limit && input.limit > 0 ? Math.floor(input.limit) : 20;
  params.limit = limit;

  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT id, turn_id, session_id, actor, outcome, latency_ms,
                      datetime(created_at, 'localtime') AS created_at_local
                 FROM agent_traces
                 ${clause}
                 ORDER BY created_at DESC
                 LIMIT $limit`;

  const db = getReadonlyDb();
  const rows = db.prepare(sql).all(params) as Array<Record<string, unknown>>;
  return {
    columns: ['id', 'turn_id', 'session_id', 'actor', 'outcome', 'latency_ms', 'created_at_local'],
    rows,
  };
}

const READ_LOG_ARGV_BYTE_CAP = 2048;

export interface LogReadInput {
  agentGroupId?: string | null;
  sessionId?: string | null;
  requestId?: string | null;
  op: string;
  argv?: string[] | null;
  ok: boolean;
  durationMs?: number | null;
  error?: string | null;
  resultJson?: string | null;
  resultRows?: number | null;
  resultBytes?: number | null;
}

export function logRead(input: LogReadInput): { message: string } {
  if (!input.op) throw new Error('log-read requires op');
  const argvJson =
    input.argv && input.argv.length > 0 ? capUtf8(JSON.stringify(input.argv), READ_LOG_ARGV_BYTE_CAP) : null;
  const db = getWritableDb();
  const info = db
    .prepare(
      `INSERT INTO chronicle_read_log
       (timestamp, agent_group_id, session_id, request_id, op, argv, ok, duration_ms, error,
        result_json, result_rows, result_bytes)
     VALUES ($ts, $agentGroupId, $sessionId, $requestId, $op, $argv, $ok, $durationMs, $error,
             $resultJson, $resultRows, $resultBytes)`,
    )
    .run({
      ts: nowIso(),
      agentGroupId: input.agentGroupId ?? null,
      sessionId: input.sessionId ?? null,
      requestId: input.requestId ?? null,
      op: input.op,
      argv: argvJson,
      ok: input.ok ? 1 : 0,
      durationMs: input.durationMs ?? null,
      error: input.error ?? null,
      resultJson: input.resultJson ?? null,
      resultRows: input.resultRows ?? null,
      resultBytes: input.resultBytes ?? null,
    });
  return { message: `Read logged (${input.op}, id=${Number(info.lastInsertRowid)})` };
}

export interface RunActivityResult {
  sections: Array<{ heading: string; table: QueryTable }>;
}

export function queryRunActivity(turnId: string): RunActivityResult {
  if (!turnId) throw new Error('query-run-activity requires turn_id');
  const db = getReadonlyDb();

  const trace = db
    .prepare(
      `SELECT turn_id, session_id, actor, outcome, created_at, completed_at,
              grounding_query, grounding_entity_ids, latency_ms, error_message
         FROM agent_traces WHERE turn_id = $turnId`,
    )
    .get({ turnId }) as Record<string, unknown> | undefined;
  if (!trace) throw new Error(`agent_trace not found for turn_id=${turnId}`);

  const createdAt = String(trace.created_at);
  const completedAt =
    trace.completed_at === null || trace.completed_at === undefined ? null : String(trace.completed_at);
  const actor = String(trace.actor);
  const sessionId = String(trace.session_id);

  const windowFilter = completedAt
    ? `datetime(timestamp) BETWEEN datetime($start) AND datetime($end)`
    : `datetime(timestamp) BETWEEN datetime($start) AND datetime($start, '+15 minutes')`;
  const windowParams: Record<string, unknown> = completedAt
    ? { start: createdAt, end: completedAt }
    : { start: createdAt };

  const writes = db
    .prepare(
      `SELECT id, timestamp, action, table_name, row_id, reason
         FROM audit_log
        WHERE actor = $actor AND ${windowFilter}
        ORDER BY id`,
    )
    .all({ actor, ...windowParams }) as Array<Record<string, unknown>>;

  let reads: Array<Record<string, unknown>>;
  try {
    reads = db
      .prepare(
        `SELECT id, timestamp, op, argv, ok, duration_ms, error
           FROM chronicle_read_log
          WHERE session_id = $sessionId AND ${windowFilter}
          ORDER BY id`,
      )
      .all({ sessionId, ...windowParams }) as Array<Record<string, unknown>>;
  } catch {
    reads = [];
  }

  return {
    sections: [
      {
        heading: `Trace ${turnId}`,
        table: {
          columns: ['turn_id', 'session_id', 'actor', 'outcome', 'created_at', 'completed_at', 'latency_ms'],
          rows: [trace],
        },
      },
      {
        heading: `Reads (${reads.length})`,
        table: { columns: ['id', 'timestamp', 'op', 'argv', 'ok', 'duration_ms', 'error'], rows: reads },
      },
      {
        heading: `Writes (${writes.length})`,
        table: { columns: ['id', 'timestamp', 'action', 'table_name', 'row_id', 'reason'], rows: writes },
      },
    ],
  };
}

function asString(v: unknown): string {
  if (typeof v !== 'string') throw new Error(`expected string, got ${typeof v}`);
  return v;
}
function asOptString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return asString(v);
}
function asOptNullableString(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return asString(v);
}
function asOptNumber(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`expected number, got ${typeof v}`);
  return v;
}
function asOptNullableNumber(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return asOptNumber(v);
}

export const TRACES_OPS = {
  'insert-trace': (argv: string[], _actor: string): { message: string } => {
    if (argv.length < 1) throw new Error('insert-trace requires a JSON payload as argument 1');
    const p = JSON.parse(argv[0]) as Record<string, unknown>;
    return insertTrace({
      turnId: asString(p.turn_id),
      sessionId: asString(p.session_id),
      actor: asString(p.actor),
      createdAt: asString(p.created_at),
      messageIdIn: asOptNullableString(p.message_id_in),
      groundingQuery: asOptString(p.grounding_query),
      groundingEntityIds: asOptString(p.grounding_entity_ids),
      groundingPayload: asOptString(p.grounding_payload),
      groundingPayloadBytes: asOptNumber(p.grounding_payload_bytes),
      rawPrompt: asOptString(p.raw_prompt),
    });
  },
  'complete-trace': (argv: string[], _actor: string): { message: string } => {
    if (argv.length < 2) throw new Error('complete-trace requires <turn_id> <json-payload>');
    const turnId = argv[0];
    if (!turnId) throw new Error('complete-trace requires <turn_id> <json-payload>');
    const p = JSON.parse(argv[1]) as Record<string, unknown>;
    return completeTrace({
      turnId,
      ...(argv[2] ? { sessionId: argv[2] } : {}),
      completedAt: asOptString(p.completed_at),
      outcome: asOptString(p.outcome) as CompleteTraceInput['outcome'],
      errorMessage: asOptNullableString(p.error_message),
      modelId: asOptNullableString(p.model_id),
      rawPrompt: asOptNullableString(p.raw_prompt),
      rawResponse: asOptNullableString(p.raw_response),
      toolCalls: asOptNullableString(p.tool_calls),
      sdkEvents: asOptNullableString(p.sdk_events),
      tokensIn: asOptNullableNumber(p.tokens_in),
      tokensOut: asOptNullableNumber(p.tokens_out),
      costUsd: asOptNullableNumber(p.cost_usd),
      usageJson: asOptNullableString(p.usage_json),
      latencyMs: asOptNullableNumber(p.latency_ms),
      messageIdOut: asOptNullableString(p.message_id_out),
    });
  },
  'sweep-traces': (_argv: string[], _actor: string): { message: string } => {
    return { message: sweepTraces().message };
  },
  'log-read': (argv: string[], _actor: string): { message: string } => {
    if (argv.length < 1) throw new Error('log-read requires a JSON payload as argument 1');
    const p = JSON.parse(argv[0]) as Record<string, unknown>;
    if (typeof p.ok !== 'boolean') throw new Error('log-read payload requires boolean ok');
    const argvField = p.argv;
    if (argvField !== undefined && argvField !== null && !Array.isArray(argvField)) {
      throw new Error('log-read payload argv must be an array');
    }
    return logRead({
      agentGroupId: asOptNullableString(p.agent_group_id),
      sessionId: asOptNullableString(p.session_id),
      requestId: asOptNullableString(p.request_id),
      op: asString(p.op),
      argv: argvField === undefined || argvField === null ? null : (argvField as unknown[]).map(String),
      ok: p.ok,
      durationMs: asOptNullableNumber(p.duration_ms),
      error: asOptNullableString(p.error),
      resultJson: asOptNullableString(p.result_json),
      resultRows: asOptNullableNumber(p.result_rows),
      resultBytes: asOptNullableNumber(p.result_bytes),
    });
  },
} as const;

export const TRACES_QUERY_OPS = {
  'query-traces': (argv: string[]): QueryTable => {
    const parsed: QueryTracesInput = {};
    let i = 0;
    while (i < argv.length) {
      const flag = argv[i];
      const val = argv[i + 1];
      switch (flag) {
        case '--session':
          parsed.session = val;
          i += 2;
          break;
        case '--actor':
          parsed.actor = val;
          i += 2;
          break;
        case '--outcome':
          parsed.outcome = val;
          i += 2;
          break;
        case '--since':
          parsed.since = val;
          i += 2;
          break;
        case '--limit':
          parsed.limit = Number(val);
          i += 2;
          break;
        default:
          throw new ChronicleInvalidInputError(`query-traces: unknown arg ${flag}`);
      }
    }
    return queryTraces(parsed);
  },
  // query-run-activity: $1=turn_id — trace + windowed reads/writes
  'query-run-activity': (argv: string[]): RunActivityResult => {
    if (argv.length < 1 || !argv[0]) throw new Error('query-run-activity requires <turn_id>');
    return queryRunActivity(argv[0]);
  },
} as const;
