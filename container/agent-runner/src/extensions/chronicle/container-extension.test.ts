import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';

import { runBeforeAgentStart } from '../../shared/agent-hooks.js';
import { composeContainerExtensions } from '../../shared/container-extensions.js';
import type { MessageInRow } from '../../core/db/messages-in.js';
import { createTurnObserverContext } from '../../core/turn-observers.js';
import { translateClaudeSdkMessage } from '../../shared/providers/claude.js';
import { ClaudeUsageBaselineTracker } from '../../shared/providers/claude-usage-baseline.js';
import type { ProviderUsage } from '../../shared/providers/types.js';
import {
  chronicleContainerExtension,
  chronicleTraceCompletion,
  chronicleTraceObserver,
} from './container-extension.js';

describe('Chronicle container extension', () => {
  const runtime = composeContainerExtensions([chronicleContainerExtension]);

  it('registers the archive step, the tool collector and the trace observer, and no input handler or pipeline kind', () => {
    expect(runtime.input).toEqual([]);
    expect([...runtime.pipelineKinds]).toEqual([]);
    expect(runtime.beforeAgentStart.map((handler) => handler.name)).toEqual(['auto-ingest']);
    expect(runtime.neutralObservers.map((observer) => [observer.type, observer.name])).toEqual([
      ['tool_execution_end', 'trace-tool-calls'],
    ]);
    expect(runtime.observers.get('chronicle')).toEqual([chronicleTraceObserver]);
  });

  it('lets batches of other groups through the archive step unchanged', async () => {
    const batch = [{ id: 'm1', kind: 'chat', content: '{"text":"hi"}' } as MessageInRow];
    const routing = { platformId: null, channelType: null, threadId: null, inReplyTo: null };
    const outcome = await runBeforeAgentStart(
      runtime.beforeAgentStart,
      { batch, routing, agentGroupId: 'other_group' },
      () => undefined,
    );
    expect(outcome).toEqual({ decision: 'continue', batch, context: [], annotations: {} });
  });
});

describe('chronicleTraceCompletion', () => {
  const ctx = (providerName: string) =>
    createTurnObserverContext({
      turnId: 'turn-1',
      sessionId: 'session-1',
      providerName,
      routing: { platformId: null, channelType: null, threadId: null, inReplyTo: null },
      initialBatchMessages: [],
      prompt: 'prompt',
      turnStartTs: 0,
      annotations: {},
    });
  const completed = {
    kind: 'completed' as const,
    resultText: 'done',
    sdkEvents: [],
    firstOutboundId: null,
    latencyMs: 1200,
    usage: {
      provider: 'claude',
      tokensIn: 10,
      tokensOut: 2,
      costUsd: 0.01,
      costEstimated: false,
      breakdown: [],
      modelId: 'claude-synthetic-1',
    },
  };

  it('writes the model id and latency of a completed turn', () => {
    const params = chronicleTraceCompletion(ctx('claude'), completed, null);
    expect(params.model_id).toBe('claude-synthetic-1');
    expect(params.latency_ms).toBe(1200);
  });

  it('records zero Claude tool calls as an empty list, and keeps Codex unrecorded', () => {
    expect(chronicleTraceCompletion(ctx('claude'), completed, null).tool_calls).toBe('[]');
    expect(chronicleTraceCompletion(ctx('codex'), completed, null).tool_calls).toBeNull();
    expect(
      chronicleTraceCompletion(ctx('claude'), { kind: 'error', errorMessage: 'boom', latencyMs: 5 }, null).tool_calls,
    ).toBe('[]');
  });

  it('keeps collected calls as they were drained', () => {
    const drained = JSON.stringify([{ tool: 'Read', input: null, started_at: '2026-01-01T00:00:00Z' }]);
    expect(chronicleTraceCompletion(ctx('codex'), completed, drained).tool_calls).toBe(drained);
  });
});

describe('chronicleTraceObserver', () => {
  const end = async (agentGroupId: string) => {
    const ctx = createTurnObserverContext({
      turnId: 'turn-1',
      sessionId: 'session-1',
      agentGroupId,
      routing: { platformId: null, channelType: null, threadId: null, inReplyTo: null },
      initialBatchMessages: [],
      prompt: 'prompt',
      turnStartTs: 0,
      annotations: {},
    });
    await chronicleTraceObserver.onTurnEnd?.(ctx, { kind: 'error', errorMessage: 'boom', latencyMs: 5 });
    return getOutboundDb().prepare("SELECT id FROM messages_out WHERE kind = 'chronicle_command'").all();
  };

  beforeEach(() => initTestSessionDb());
  afterEach(() => closeSessionDb());

  it('closes a trace only for the groups the Host opened one for, though every turn carries an id', async () => {
    expect(await end('ordinary_group')).toHaveLength(0);
    expect(await end('chronicle_agent')).toHaveLength(1);
  });
});

describe('trace usage of a Claude session', () => {
  const MODEL = 'claude-synthetic-1';
  const SDK_SESSION = '00000000-0000-4000-8000-0000000000aa';

  const sdkResult = (totals: [number, number, number, number], cost: number): ProviderUsage => {
    const [input, cacheRead, cacheWrite, output] = totals;
    const event = translateClaudeSdkMessage({
      type: 'result',
      subtype: 'success',
      result: 'ok',
      session_id: SDK_SESSION,
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: cost,
      modelUsage: {
        [MODEL]: {
          inputTokens: input,
          cacheReadInputTokens: cacheRead,
          cacheCreationInputTokens: cacheWrite,
          outputTokens: output,
          costUSD: cost,
        },
      },
    }).find((e) => e.type === 'result') as { usage: ProviderUsage };
    return event.usage;
  };

  const endTurn = async (turnId: string, usage: ProviderUsage, providerName = 'claude') => {
    const ctx = createTurnObserverContext({
      turnId,
      sessionId: 'session-1',
      agentGroupId: 'chronicle_agent',
      providerName,
      routing: { platformId: null, channelType: null, threadId: null, inReplyTo: null },
      initialBatchMessages: [],
      prompt: 'prompt',
      turnStartTs: 0,
      annotations: {},
    });
    await chronicleTraceObserver.onTurnEnd?.(ctx, {
      kind: 'completed',
      resultText: 'done',
      sdkEvents: [],
      firstOutboundId: null,
      latencyMs: 10,
      usage,
    });
  };

  const tracePayloads = () =>
    (
      getOutboundDb()
        .prepare("SELECT content FROM messages_out WHERE kind = 'chronicle_command' ORDER BY seq")
        .all() as Array<{ content: string }>
    )
      .map((row) => JSON.parse(row.content) as { op: string; argv: string[] })
      .filter((cmd) => cmd.op === 'complete-trace')
      .map((cmd) => JSON.parse(cmd.argv[1]) as Record<string, unknown>);

  beforeEach(() => initTestSessionDb());
  afterEach(() => closeSessionDb());

  it('records each turn of a running Claude session as that turn, not the session total', async () => {
    const tracker = new ClaudeUsageBaselineTracker(null);
    await endTurn('turn-1', tracker.attach(sdkResult([10, 1000, 100, 10], 0.3)));
    await endTurn('turn-2', tracker.attach(sdkResult([25, 2500, 250, 22], 0.75)));
    await endTurn('turn-3', tracker.attach(sdkResult([30, 3000, 300, 30], 0.9)));

    const [first, second, third] = tracePayloads();
    expect(first).toMatchObject({ tokens_in: 1110, tokens_out: 10 });
    expect(first.cost_usd as number).toBeCloseTo(0.3, 9);
    expect(second).toMatchObject({ tokens_in: 1665, tokens_out: 12 });
    expect(second.cost_usd as number).toBeCloseTo(0.45, 9);
    expect(third).toMatchObject({ tokens_in: 555, tokens_out: 8 });
    expect(third.cost_usd as number).toBeCloseTo(0.15, 9);

    const envelope = JSON.parse(second.usage_json as string) as Record<string, unknown>;
    expect(envelope).toMatchObject({ tokensIn: 1665, tokensOut: 12 });
    expect(envelope.cumulativeSnapshot).toMatchObject({ tokensIn: 2775, tokensOut: 22 });
  });

  it('continues a resumed session from the cost-state baseline instead of recounting earlier turns', async () => {
    const tracker = new ClaudeUsageBaselineTracker({
      source: 'cost-state',
      costUsd: 0.3,
      models: {
        [MODEL]: {
          inputTokens: 10,
          cacheReadInputTokens: 1000,
          cacheCreationInputTokens: 100,
          outputTokens: 10,
          costUSD: 0.3,
        },
      },
      tokensSinceSplit: null,
    });
    await endTurn('turn-1', tracker.attach(sdkResult([25, 2500, 250, 22], 0.75)));
    const [only] = tracePayloads();
    expect(only).toMatchObject({ tokens_in: 1665, tokens_out: 12 });
    expect(only.cost_usd as number).toBeCloseTo(0.45, 9);
  });

  it('keeps per-turn usage of other providers as reported', async () => {
    const codex: ProviderUsage = {
      provider: 'codex',
      tokensIn: 400,
      tokensOut: 40,
      costUsd: 0.02,
      costEstimated: true,
      breakdown: [{ key: 'input_tokens', label: 'Input', value: 400 }],
      modelId: 'gpt-synthetic',
    };
    await endTurn('turn-1', codex, 'codex');
    await endTurn('turn-2', codex, 'codex');
    const payloads = tracePayloads();
    for (const payload of payloads) {
      expect(payload).toMatchObject({ tokens_in: 400, tokens_out: 40, cost_usd: 0.02 });
      expect(JSON.parse(payload.usage_json as string)).toEqual(codex);
    }
  });
});
