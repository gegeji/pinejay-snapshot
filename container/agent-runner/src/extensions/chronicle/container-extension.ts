import { defineContainerExtension } from '../../shared/container-extensions.js';
import { completeTrace, type CompleteTraceParams } from './chronicle-trace-complete.js';
import { runChronicleIngestStep, type ChronicleIngestStepLabels } from './chronicle-ingest-step.js';
import type { ProviderUsage } from '../../shared/providers/types.js';
import {
  billedInput,
  deltaFromReportedBaseline,
  dominantDeltaModel,
  snapshotFromUsageJson,
  turnUsageJson,
} from '@shared/usage-cumulative.js';
import type { TurnObserver, TurnObserverContext, TurnOutcome } from '../../core/turn-observers.js';
import { TraceToolCalls } from './tool-calls.js';

const INGEST_LABELS: ChronicleIngestStepLabels = {
  successLogPrefix: 'Chronicle auto-ingest',
  failure: { summary: 'Chronicle ingest failed before LLM turn', logPrefix: 'Chronicle auto-ingest failed' },
};

const turnToolCalls = new TraceToolCalls();

function usageTraceFields(usage: ProviderUsage | null | undefined): {
  model_id?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  cost_usd?: number | null;
  usage_json?: string | null;
} {
  if (!usage) return {};
  const raw = JSON.stringify(usage);
  const snapshot = isCumulativeSnapshot(usage) ? snapshotFromUsageJson(raw) : null;
  if (snapshot) {
    const delta = deltaFromReportedBaseline(snapshot, raw);
    const modelId = dominantDeltaModel(delta.models) ?? usage.modelId ?? null;
    return {
      model_id: modelId,
      tokens_in: billedInput(delta.total),
      tokens_out: delta.total.output,
      cost_usd: delta.total.costUsd,
      usage_json: turnUsageJson(raw, delta, modelId),
    };
  }
  return {
    tokens_in: usage.tokensIn,
    tokens_out: usage.tokensOut,
    cost_usd: usage.costUsd,
    usage_json: raw,
  };
}

function isCumulativeSnapshot(usage: ProviderUsage): boolean {
  return usage.cumulative === true && usage.provider === 'claude' && Boolean(usage.providerSessionId);
}

function traceToolCalls(providerName: string | undefined, drained: string | null): string | null {
  if (drained !== null) return drained;
  return providerName === 'claude' ? '[]' : null;
}

const CHRONICLE_TRACED_GROUPS: ReadonlySet<string> = new Set(['chronicle_agent', 'chronicle_compiler']);

export function chronicleTraceCompletion(
  ctx: TurnObserverContext,
  outcome: TurnOutcome,
  drainedToolCalls: string | null,
): CompleteTraceParams {
  const tool_calls = traceToolCalls(ctx.providerName, drainedToolCalls);
  if (outcome.kind === 'completed') {
    return {
      turn_id: ctx.turnId,
      completed_at: new Date().toISOString(),
      outcome: 'completed',
      model_id: outcome.usage?.modelId ?? null,
      raw_prompt: ctx.prompt,
      raw_response: outcome.resultText,
      tool_calls,
      sdk_events: outcome.sdkEvents.length > 0 ? JSON.stringify(outcome.sdkEvents) : null,
      message_id_out: outcome.firstOutboundId,
      latency_ms: outcome.latencyMs,
      ...usageTraceFields(outcome.usage),
    };
  }
  return {
    turn_id: ctx.turnId,
    completed_at: new Date().toISOString(),
    outcome: 'error',
    raw_prompt: ctx.prompt,
    tool_calls,
    error_message: outcome.errorMessage,
    latency_ms: outcome.latencyMs,
  };
}

export const chronicleTraceObserver: TurnObserver = {
  name: 'completeTrace',
  owner: 'chronicle',
  onTurnStart: () => {
    turnToolCalls.reset();
  },
  onTurnEnd: (ctx, outcome) => {
    if (!ctx.agentGroupId || !CHRONICLE_TRACED_GROUPS.has(ctx.agentGroupId)) return;
    completeTrace(chronicleTraceCompletion(ctx, outcome, turnToolCalls.drainJson()));
  },
};

export const chronicleContainerExtension = defineContainerExtension({
  id: 'chronicle',
  owner: 'chronicle',
  setup(api) {
    api.registerTurnObserver(chronicleTraceObserver);
    api.on('tool_execution_end', {
      name: 'trace-tool-calls',
      handle: (event) => turnToolCalls.record(event),
    });
    api.on('before_agent_start', {
      name: 'auto-ingest',
      timeoutMs: null,
      handle: ({ batch, routing, agentGroupId, cwd }) =>
        runChronicleIngestStep([...batch], routing, { agentGroupId, cwd }, INGEST_LABELS).status === 'failed'
          ? { decision: 'stop', reason: 'chronicle ingest failed' }
          : undefined,
    });
  },
});
