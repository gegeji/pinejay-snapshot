import { describe, expect, test } from 'bun:test';

import { claudePartialMessageOptions, translateClaudeSdkMessage } from './claude.js';

describe('Claude SDK event translation', () => {
  test('treats compact boundaries as a distinct compacted event, not a final result', () => {
    const events = translateClaudeSdkMessage({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { pre_tokens: 168459 },
    });

    expect(events).toContainEqual({ type: 'activity' });
    expect(events).toContainEqual({
      type: 'compacted',
      text: 'Context compacted (168,459 tokens compacted).',
    });
    expect(events.some((event) => event.type === 'result')).toBe(false);
  });

  test('keeps SDK result messages as final results', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      result: 'final answer',
    });

    expect(events).toContainEqual({ type: 'activity' });
    expect(events).toContainEqual({ type: 'result', text: 'final answer', isError: false });
  });

  test('captures authoritative usage + cost from a result message', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      result: 'done',
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
      },
      total_cost_usd: 0.0123,
      modelUsage: { 'claude-opus-4-8': { contextWindow: 200000 } },
    });
    const result = events.find((e) => e.type === 'result');
    expect(result).toBeDefined();
    const usage = (result as { usage?: unknown }).usage as {
      provider: string;
      tokensIn: number;
      tokensOut: number;
      costUsd: number;
      costEstimated: boolean;
      breakdown: Array<{ key: string; value: number }>;
      modelId: string | null;
    };
    expect(usage.provider).toBe('claude');
    expect(usage.tokensIn).toBe(150);
    expect(usage.tokensOut).toBe(50);
    expect(usage.costUsd).toBe(0.0123);
    expect(usage.costEstimated).toBe(false);
    expect(usage.modelId).toBe('claude-opus-4-8');
    expect(usage.breakdown.map((b) => b.key)).toEqual([
      'input_tokens',
      'cache_read_input_tokens',
      'cache_creation_input_tokens',
      'output_tokens',
    ]);
  });

  test('reports the SDK running totals as a cumulative snapshot of its session', () => {
    const events = translateClaudeSdkMessage({
      type: 'result',
      result: 'done',
      session_id: 'sdk-session-1',
      usage: { input_tokens: 3, output_tokens: 4 },
      total_cost_usd: 0.5,
      modelUsage: {
        'claude-opus-4-8': {
          inputTokens: 30,
          cacheReadInputTokens: 1000,
          cacheCreationInputTokens: 200,
          outputTokens: 40,
          costUSD: 0.5,
        },
      },
    });
    const usage = (events.find((e) => e.type === 'result') as { usage?: Record<string, unknown> }).usage;
    expect(usage?.cumulative).toBe(true);
    expect(usage?.providerSessionId).toBe('sdk-session-1');
    expect(usage?.costUsd).toBe(0.5);
    expect(usage?.tokensIn).toBe(1230);
  });

  test('result without usage carries no usage field (stays NULL downstream)', () => {
    const events = translateClaudeSdkMessage({ type: 'result', result: 'no usage' });
    const result = events.find((e) => e.type === 'result') as { usage?: unknown };
    expect(result.usage).toBeUndefined();
  });

  test('a task notification is liveness only, never text for the chat', () => {
    for (const summary of [
      'Search Gardner Roman chapter for verism',
      'cd /workspace/extra/kb/epub; grep -ril "transformer" --include=*.html . | head',
      'Find the pages that mention the Tivoli General',
    ]) {
      const events = translateClaudeSdkMessage({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-1',
        tool_use_id: 'toolu_1',
        status: 'completed',
        output_file: '/tmp/task-1.out',
        summary,
      });
      expect(events).toEqual([{ type: 'activity' }]);
    }
  });
});

describe('claude per-model usage attribution', () => {
  function resultUsage(modelUsage: Record<string, unknown> | undefined): {
    modelId: string | null;
    tokensIn: number;
    tokensOut: number;
    rawUsage?: { modelUsage?: Record<string, unknown> };
  } {
    const events = translateClaudeSdkMessage({
      type: 'result',
      result: 'done',
      usage: { input_tokens: 10, output_tokens: 5 },
      total_cost_usd: 1,
      ...(modelUsage ? { modelUsage } : {}),
    });
    const result = events.find((e) => e.type === 'result') as { usage?: unknown };
    return result.usage as {
      modelId: string | null;
      tokensIn: number;
      tokensOut: number;
      rawUsage?: { modelUsage?: Record<string, unknown> };
    };
  }

  const sonnet = {
    inputTokens: 28,
    cacheReadInputTokens: 1_904_950,
    cacheCreationInputTokens: 119_654,
    outputTokens: 58_433,
    costUSD: 2.1,
  };
  const haiku = {
    inputTokens: 10,
    cacheReadInputTokens: 200,
    cacheCreationInputTokens: 0,
    outputTokens: 30,
    costUSD: 0.01,
  };

  test('attributes the turn to the largest-token model, not the first key', () => {
    expect(resultUsage({ 'claude-haiku-4-5': haiku, 'claude-sonnet-4-6': sonnet }).modelId).toBe('claude-sonnet-4-6');
  });

  test('is order-independent', () => {
    expect(resultUsage({ 'claude-sonnet-4-6': sonnet, 'claude-haiku-4-5': haiku }).modelId).toBe('claude-sonnet-4-6');
  });

  test('breaks ties on model id so identical turns attribute identically', () => {
    const a = { inputTokens: 5, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 };
    expect(resultUsage({ 'model-b': a, 'model-a': { ...a } }).modelId).toBe('model-a');
  });

  test('totals tokens across EVERY model, matching the whole-turn cost beside them', () => {
    const usage = resultUsage({ 'claude-sonnet-4-6': sonnet, 'claude-haiku-4-5': haiku });
    expect(usage.tokensIn).toBe(28 + 1_904_950 + 119_654 + (10 + 200 + 0));
    expect(usage.tokensOut).toBe(58_433 + 30);
  });

  test('falls back to the top-level usage when no per-model split is reported', () => {
    expect(resultUsage(undefined).tokensIn).toBe(10);
    const contextOnly = resultUsage({ 'claude-opus-4-8': { contextWindow: 200_000 } });
    expect(contextOnly.tokensIn).toBe(10);
    expect(contextOnly.tokensOut).toBe(5);
  });

  test('retains the full per-model split for the ledger', () => {
    const usage = resultUsage({ 'claude-sonnet-4-6': sonnet, 'claude-haiku-4-5': haiku });
    expect(Object.keys(usage.rawUsage?.modelUsage ?? {}).sort()).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-6']);
    expect((usage.rawUsage?.modelUsage?.['claude-haiku-4-5'] as { costUSD: number }).costUSD).toBe(0.01);
  });
});

describe('Claude partial messages', () => {
  const streamEvent = (event: Record<string, unknown>, parent: string | null = null) => ({
    type: 'stream_event',
    event,
    parent_tool_use_id: parent,
    uuid: 'u-1',
    session_id: 's-1',
  });
  const textDelta = (text: string) =>
    streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
  const deltasOf = (message: unknown) => translateClaudeSdkMessage(message).filter((e) => e.type === 'text-delta');

  test('turns a text_delta of the top-level assistant into a text-delta event', () => {
    expect(translateClaudeSdkMessage(textDelta('Hel'))).toEqual([
      { type: 'activity' },
      { type: 'text-delta', text: 'Hel' },
    ]);
  });

  test('marks the start of each assistant message so earlier text is dropped', () => {
    const start = streamEvent({ type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } });
    expect(deltasOf(start)).toEqual([{ type: 'text-delta', text: '', restart: true }]);
  });

  test('ignores tool input, thinking, block boundaries and empty text', () => {
    for (const delta of [
      { type: 'input_json_delta', partial_json: '{"a":' },
      { type: 'thinking_delta', thinking: 'hmm' },
      { type: 'signature_delta', signature: 'x' },
      { type: 'text_delta', text: '' },
    ]) {
      expect(deltasOf(streamEvent({ type: 'content_block_delta', index: 1, delta }))).toEqual([]);
    }
    for (const type of ['content_block_start', 'content_block_stop', 'message_delta', 'message_stop']) {
      expect(deltasOf(streamEvent({ type }))).toEqual([]);
    }
  });

  test('ignores the text of a sub-agent', () => {
    const subAgentText = streamEvent(
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      'toolu_1',
    );
    expect(deltasOf(subAgentText)).toEqual([]);
    expect(deltasOf(streamEvent({ type: 'message_start', message: {} }, 'toolu_1'))).toEqual([]);
  });

  test('asks the SDK for partial messages only when the query wants text deltas', () => {
    expect(claudePartialMessageOptions(true)).toEqual({ includePartialMessages: true });
    expect(claudePartialMessageOptions(false)).toEqual({});
    expect(claudePartialMessageOptions(undefined)).toEqual({});
  });

  test('keeps the final result untouched by the partial stream', () => {
    expect(translateClaudeSdkMessage({ type: 'result', result: 'final answer' })).toContainEqual({
      type: 'result',
      text: 'final answer',
      isError: false,
    });
  });
});
