import { enqueueChronicleCommand } from './chronicle-enqueue.js';
import { capUtf8 } from '../../core/util/text.js';

const FIELD_BYTE_CAP = 32 * 1024;

function log(msg: string): void {
  console.error(`[chronicle-trace] ${msg}`);
}

export interface CompleteTraceParams {
  turn_id: string | null | undefined;
  completed_at: string;
  outcome: 'completed' | 'error';
  model_id?: string | null;
  raw_prompt?: string | null;
  raw_response?: string | null;
  tool_calls?: string | null;
  sdk_events?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  cost_usd?: number | null;
  usage_json?: string | null;
  latency_ms?: number | null;
  error_message?: string | null;
  message_id_out?: string | null;
}

export function completeTrace(params: CompleteTraceParams): void {
  const { turn_id, ...rest } = params;
  if (!turn_id) return;

  const payload: Record<string, unknown> = {};
  if (rest.completed_at != null) payload.completed_at = rest.completed_at;
  if (rest.outcome != null) payload.outcome = rest.outcome;
  if (rest.model_id != null) payload.model_id = rest.model_id;
  if (rest.raw_prompt != null) payload.raw_prompt = capUtf8(rest.raw_prompt, FIELD_BYTE_CAP);
  if (rest.raw_response != null) payload.raw_response = capUtf8(rest.raw_response, FIELD_BYTE_CAP);
  if (rest.tool_calls != null) payload.tool_calls = capUtf8(rest.tool_calls, FIELD_BYTE_CAP);
  if (rest.sdk_events != null) payload.sdk_events = capUtf8(rest.sdk_events, FIELD_BYTE_CAP);
  if (rest.tokens_in != null) payload.tokens_in = rest.tokens_in;
  if (rest.tokens_out != null) payload.tokens_out = rest.tokens_out;
  if (rest.cost_usd != null) payload.cost_usd = rest.cost_usd;
  if (rest.usage_json != null) payload.usage_json = capUtf8(rest.usage_json, FIELD_BYTE_CAP);
  if (rest.latency_ms != null) payload.latency_ms = rest.latency_ms;
  if (rest.error_message != null) payload.error_message = rest.error_message;
  if (rest.message_id_out != null) payload.message_id_out = rest.message_id_out;

  if (Object.keys(payload).length === 0) {
    log(`skip — empty payload for turn_id=${turn_id}`);
    return;
  }

  try {
    const msgId = enqueueChronicleCommand({
      op: 'complete-trace',
      argv: [turn_id, JSON.stringify(payload)],
      actor: 'agent-runner',
    });
    log(`complete-trace enqueued (${params.outcome}) for turn_id=${turn_id} as ${msgId}`);
  } catch (err) {
    log(`complete-trace enqueue failed for turn_id=${turn_id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
