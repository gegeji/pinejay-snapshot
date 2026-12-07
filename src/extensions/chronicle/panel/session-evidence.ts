import type Database from 'better-sqlite3';

import { getReadonlyDb } from '../db/connection.js';
import type { SessionEvidenceReader, SessionTurnEvidence } from '../../../shared/contracts/host-service.js';

function parse(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const TURN_TOOL_CALLS_BYTES = 256 * 1024;

export function readChronicleSessionEvidence(
  sessionId: string,
  turnIds: readonly string[],
  db: Database.Database = getReadonlyDb(),
): SessionTurnEvidence[] {
  if (turnIds.length === 0) return [];
  const ids = [...new Set(turnIds)].slice(0, 200);
  const rows = db
    .prepare(
      `
    SELECT turn_id, message_id_in, model_id, usage_json, latency_ms, outcome, completed_at,
      CASE WHEN length(CAST(tool_calls AS BLOB)) <= ${TURN_TOOL_CALLS_BYTES} THEN tool_calls ELSE NULL END AS tool_calls,
      length(CAST(tool_calls AS BLOB)) > ${TURN_TOOL_CALLS_BYTES} AS tools_oversized,
      CASE WHEN json_valid(tool_calls) AND json_type(tool_calls) = 'array' THEN
        (SELECT COALESCE(SUM(CASE WHEN type = 'object' THEN CASE
          WHEN json_type(value, '$.tool') = 'text' THEN 1
          WHEN json_type(value, '$.dropped_over_cap') = 'integer' THEN MAX(0, json_extract(value, '$.dropped_over_cap'))
          ELSE 0 END ELSE 0 END), 0) FROM json_each(tool_calls))
      ELSE NULL END AS tool_count
    FROM agent_traces
    WHERE session_id = ? AND turn_id IN (${ids.map(() => '?').join(',')})
  `,
    )
    .all(sessionId, ...ids) as Array<{
    turn_id: string;
    message_id_in: string | null;
    model_id: string | null;
    usage_json: string | null;
    latency_ms: number | null;
    outcome: string | null;
    completed_at: string | null;
    tool_calls: string | null;
    tools_oversized: number | null;
    tool_count: number | null;
  }>;
  return rows.flatMap((row) => {
    if (!row.message_id_in) return [];
    const usage = record(parse(row.usage_json));
    const calls = parse(row.tool_calls);
    const dropped = Array.isArray(calls)
      ? calls.reduce(
          (n: number, call) =>
            n + (typeof record(call)?.dropped_over_cap === 'number' ? (record(call)!.dropped_over_cap as number) : 0),
          0,
        )
      : 0;
    const toolCount = row.tool_count;
    const model = usage?.modelId ?? usage?.model;
    return [
      {
        turnId: row.turn_id,
        messageId: row.message_id_in,
        modelId: row.model_id ?? (typeof model === 'string' ? model : null),
        latencyMs: typeof row.latency_ms === 'number' && row.latency_ms >= 0 ? row.latency_ms : null,
        outcome: row.outcome,
        completedAt: row.completed_at,
        toolsTruncated:
          Boolean(row.tools_oversized) ||
          (row.tool_calls !== null && !Array.isArray(calls)) ||
          dropped > 0 ||
          (toolCount ?? 0) > 200,
        toolCount,
        tools: Array.isArray(calls)
          ? calls.slice(0, 200).flatMap((value, index) => {
              const call = record(value);
              if (!call || typeof call.tool !== 'string') return [];
              return [
                {
                  id: `chronicle:${row.turn_id}:${index}`,
                  name: call.tool,
                  startedAt: typeof call.started_at === 'string' ? call.started_at : null,
                  input: typeof call.input === 'string' ? (parse(call.input) ?? call.input) : (call.input ?? null),
                  output: null,
                  status: 'unknown' as const,
                },
              ];
            })
          : null,
      },
    ];
  });
}

export const chronicleSessionEvidenceReader: SessionEvidenceReader = {
  name: 'chronicle',
  read: (sessionId, turnIds) => readChronicleSessionEvidence(sessionId, turnIds),
};
