import type {
  OutboundKindHandler,
  OutboundKindRow,
  WithSessionInboundDb,
} from '../../shared/contracts/host-service.js';
import { USAGE_RECORD_KIND } from '../../shared/contracts/shared/usage-record.js';
import { cancelDelivery, markDelivered } from '../../shared/db/session-db.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { insertUsageTurn, type UsageTurnRow } from '../../shared/db/usage-turns.js';
import { log } from '../../shared/log.js';

export async function settleUsageRecord(
  row: OutboundKindRow,
  rawUsageRow: string | undefined,
  ctx: { readonly agentGroupId: string; readonly sessionId: string },
  withInboundDb: WithSessionInboundDb,
): Promise<void> {
  const parsed = parseUsageRow(rawUsageRow);
  if (!parsed.ok) {
    recordRuntimeEvent({
      severity: 'error',
      summary: `record_usage payload malformed: ${parsed.reason}`,
      agentGroupId: ctx.agentGroupId,
      sessionId: ctx.sessionId,
      detail: { kind: 'chronicle.dispatch-malformed', messageId: row.id, reason: parsed.reason },
    });
    await withInboundDb((inDb) => cancelDelivery(inDb, row.id, `record-usage-malformed: ${parsed.reason}`));
    return;
  }

  const usage: UsageTurnRow = { ...parsed.value, agent_group_id: ctx.agentGroupId, session_id: ctx.sessionId };
  try {
    insertUsageTurn(usage);
  } catch (err) {
    log.warn('record-usage insert failed', {
      sessionId: ctx.sessionId,
      agentGroupId: ctx.agentGroupId,
      messageId: row.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  await withInboundDb((inDb) => markDelivered(inDb, row.id, null));
}

export const usageRecordOutboundKind: OutboundKindHandler = {
  kind: USAGE_RECORD_KIND,
  handle: (row, context, withInboundDb) => settleUsageRecord(row, row.content, context, withInboundDb),
};

type UsageRowParse = { ok: true; value: UsageTurnRow } | { ok: false; reason: string };

function parseUsageRow(raw: string | undefined): UsageRowParse {
  if (typeof raw !== 'string') return { ok: false, reason: 'missing-argv0' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: `json-parse: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (parsed === null || typeof parsed !== 'object') return { ok: false, reason: 'not-object' };
  const o = parsed as Record<string, unknown>;
  if (typeof o.usage_uuid !== 'string' || o.usage_uuid.length === 0) return { ok: false, reason: 'missing-usage_uuid' };
  if (typeof o.created_at !== 'string' || o.created_at.length === 0) return { ok: false, reason: 'missing-created_at' };
  return {
    ok: true,
    value: {
      usage_uuid: o.usage_uuid,
      created_at: o.created_at,
      agent_group_id: asStr(o.agent_group_id) ?? '',
      session_id: asStr(o.session_id) ?? '',
      turn_id: asStrOrNull(o.turn_id),
      kind: asStrOrNull(o.kind),
      channel: asStrOrNull(o.channel),
      provider: asStrOrNull(o.provider),
      model_id: asStrOrNull(o.model_id),
      tokens_in: asNumOrNull(o.tokens_in),
      tokens_out: asNumOrNull(o.tokens_out),
      cache_read_tokens: asNumOrNull(o.cache_read_tokens),
      cache_write_tokens: asNumOrNull(o.cache_write_tokens),
      cost_usd: asNumOrNull(o.cost_usd),
      cost_estimated: o.cost_estimated === 1 || o.cost_estimated === true ? 1 : 0,
      usage_json: asStrOrNull(o.usage_json),
      provider_session_id: asStrOrNull(o.provider_session_id),
      cumulative: o.cumulative === 1 || o.cumulative === true ? 1 : 0,
    },
  };
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
function asStrOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
function asNumOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
