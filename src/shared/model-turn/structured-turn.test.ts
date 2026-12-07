import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { runStructuredTurn, TurnActivity, type StructuredTurnQuery } from './structured-turn.js';

afterEach(() => vi.useRealTimers());

function run(queryImpl: StructuredTurnQuery, onUsage = vi.fn(), activity = new TurnActivity()) {
  return runStructuredTurn({
    label: 'verify',
    model: 'test-model',
    content: 'sample',
    schema: {},
    env: () => ({}),
    scratchPrefix: 'claude-idle-test-',
    idleTimeoutMs: 1000,
    timeoutMs: 60_000,
    queryImpl,
    onUsage,
    activity,
  });
}

it('keeps a long SDK stream alive and parses only its structured result and usage', async () => {
  vi.useFakeTimers();
  const onUsage = vi.fn();
  const activity = new TurnActivity();
  const result = run(
    async function* ({ options }) {
      expect(options.includePartialMessages).toBe(true);
      for (let i = 0; i < 4; ++i) {
        await new Promise((resolve) => setTimeout(resolve, 850));
        yield { type: 'stream_event' } as SDKMessage;
      }
      yield {
        type: 'result',
        subtype: 'success',
        structured_output: { ok: true },
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 5,
          output_tokens: 8000,
          output_tokens_details: { thinking_tokens: 7193 },
        },
      } as SDKMessage;
    },
    onUsage,
    activity,
  );
  await vi.advanceTimersByTimeAsync(3400);
  await expect(result).resolves.toEqual({ ok: true });
  expect(activity.maxIdleMs).toBe(850);
  expect(onUsage).toHaveBeenCalledWith({
    inputTokens: 17,
    cachedInputTokens: 10,
    outputTokens: 8000,
    reasoningOutputTokens: 7193,
  });
});

it('aborts a silent stream one idle interval after its last upstream activity', async () => {
  vi.useFakeTimers();
  const activity = new TurnActivity();
  const aborted = vi.fn();
  const result = run(
    async function* ({ options }) {
      await new Promise<void>((resolve) =>
        options.abortController!.signal.addEventListener('abort', () => {
          aborted();
          resolve();
        }),
      );
      yield { type: 'result', subtype: 'error_during_execution', is_error: true } as SDKMessage;
    },
    vi.fn(),
    activity,
  );
  const rejected = expect(result).rejects.toThrow('verify stalled (no output for 1s)');
  for (let i = 0; i < 3; ++i) {
    await vi.advanceTimersByTimeAsync(900);
    activity.mark();
  }
  await vi.advanceTimersByTimeAsync(999);
  expect(aborted).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(aborted).toHaveBeenCalledTimes(1);
});

it('retains the SDK error subtype and reports unavailable thinking usage as null', async () => {
  const usage = vi.fn();
  const result = run(async function* () {
    yield {
      type: 'result',
      subtype: 'error_max_structured_output_retries',
      is_error: true,
      usage: { input_tokens: 4, output_tokens: 20 },
      errors: ['x'.repeat(500)],
    } as SDKMessage;
  }, usage);
  await expect(result).rejects.toThrow('error_max_structured_output_retries');
  expect(usage).toHaveBeenCalledWith({
    inputTokens: 4,
    cachedInputTokens: null,
    outputTokens: 20,
    reasoningOutputTokens: null,
  });
});
