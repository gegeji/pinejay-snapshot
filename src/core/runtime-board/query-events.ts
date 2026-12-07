import {
  getRuntimeEvents as getRuntimeEventRows,
  getRuntimeEventsForCausation,
  type RuntimeEventQuery,
  type RuntimeEventRow,
} from '../../shared/db/runtime-events.js';
import { isJsonObject, safeJsonParse } from '../../shared/util/safe-json.js';
import type { RuntimeEventSeverity } from '../../shared/contracts/shared/runtime-event-kinds.js';
import type { EventView } from './types-v2.js';

export function getRuntimeEvents(query: RuntimeEventQuery = {}): EventView[] {
  return getRuntimeEventRows(query).map(rowToEventView);
}

export function getRuntimeEventChain(eventId: string, maxDepth = 10): EventView[] {
  const start = lookupEventById(eventId);
  if (!start) return [];

  const chain: RuntimeEventRow[] = [start];
  if (start.causation_id) {
    chain.push(...getRuntimeEventsForCausation(start.causation_id, maxDepth - 1));
  }

  chain.sort((a, b) => {
    const ta = Date.parse(a.occurred_at);
    const tb = Date.parse(b.occurred_at);
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return chain.map(rowToEventView);
}

export function findEventById(eventId: string): EventView | null {
  const row = lookupEventById(eventId);
  return row ? rowToEventView(row) : null;
}

function lookupEventById(eventId: string): RuntimeEventRow | null {
  const rows = getRuntimeEventsForCausation(eventId, 1);
  return rows[0] ?? null;
}

export function rowToEventView(row: RuntimeEventRow): EventView {
  return {
    id: row.id,
    kind: row.kind,
    severity: row.severity as RuntimeEventSeverity,
    occurredAt: row.occurred_at,
    agentGroupId: row.agent_group_id,
    sessionId: row.session_id,
    taskId: row.task_id,
    causationId: row.causation_id,
    summary: row.summary,
    detail: parseDetail(row.detail_json, row.kind),
  };
}

function parseDetail(detailJson: string, kind: string): Record<string, unknown> {
  const parsed = safeJsonParse(detailJson);
  if (parsed.err || !isJsonObject(parsed.value)) {
    return { kind, __parse_error: parsed.err?.message ?? 'detail_json not an object' };
  }
  return parsed.value;
}
