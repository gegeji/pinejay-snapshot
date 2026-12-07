import { describe, expect, test } from 'bun:test';

import { accumulateCodexTokenUsage, buildCodexUsage, captureCodexTokenUsage } from './codex.js';

describe('buildCodexUsage', () => {
  test('returns undefined when no token usage was captured', () => {
    expect(buildCodexUsage('gpt-5.5', null)).toBeUndefined();
  });

  test('normalizes the per-turn delta and preserves the complete native tokenUsage envelope', () => {
    const rawUsageEvent = {
      threadId: 'thread-current',
      turnId: 'turn-current',
      tokenUsage: {
        last: {
          totalTokens: 1500,
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 500,
          reasoningOutputTokens: 300,
          futureTokenMetric: 17,
        },
        total: {
          totalTokens: 7700,
          inputTokens: 6000,
          cachedInputTokens: 4800,
          outputTokens: 1700,
          reasoningOutputTokens: 1500,
        },
        modelContextWindow: 400_000,
        futureEnvelopeField: { source: 'app-server' },
      },
    };
    const captured = captureCodexTokenUsage(rawUsageEvent);
    const usage = buildCodexUsage('gpt-5.5', captured);
    expect(captured?.last.totalTokens).toBe(1500);
    expect(captured?.total?.totalTokens).toBe(7700);
    expect(captured?.modelContextWindow).toBe(400_000);
    expect(captured?.rawUsage).toEqual(rawUsageEvent);

    expect(usage).toBeDefined();
    expect(usage!.provider).toBe('codex');
    expect(usage!.tokensIn).toBe(1000);
    expect(usage!.tokensOut).toBe(500);
    expect(usage!.costEstimated).toBe(true);
    expect(usage!.breakdown.map((b) => b.key)).toEqual([
      'total_tokens',
      'input_tokens',
      'cached_input_tokens',
      'output_tokens',
      'reasoning_output_tokens',
      'model_context_window',
    ]);
    expect(usage!.breakdown.find((b) => b.key === 'total_tokens')!.value).toBe(1500);
    expect(usage!.breakdown.find((b) => b.key === 'cached_input_tokens')!.value).toBe(200);
    expect(usage!.breakdown.find((b) => b.key === 'model_context_window')!.value).toBe(400_000);
    expect(usage!.rawUsage).toEqual(rawUsageEvent);
    expect(usage!.modelId).toBe('gpt-5.5');
  });

  test('counts reasoning once because Codex outputTokens already include it', () => {
    const usage = buildCodexUsage(
      'gpt-5.6-terra',
      captureCodexTokenUsage({
        tokenUsage: {
          last: {
            totalTokens: 102_000,
            inputTokens: 100_000,
            cachedInputTokens: 90_000,
            outputTokens: 2_000,
            reasoningOutputTokens: 1_200,
          },
        },
      }),
    );
    expect(usage!.tokensOut).toBe(2_000);
    expect(usage!.breakdown.find((b) => b.key === 'reasoning_output_tokens')!.value).toBe(1_200);
    expect(usage!.costUsd).toBeCloseTo(0.0775, 10);
  });

  test('keeps an absent cumulative snapshot and context window absent rather than fabricating values', () => {
    const usage = buildCodexUsage(
      'mystery-model',
      captureCodexTokenUsage({
        threadId: 'thread-current',
        turnId: 'turn-current',
        tokenUsage: {
          last: {
            totalTokens: 15,
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 5,
            reasoningOutputTokens: 0,
          },
        },
      }),
    );
    expect(usage!.tokensIn).toBe(10);
    expect(usage!.costUsd).toBeNull();
    expect(usage!.costEstimated).toBe(true);
    expect(usage!.breakdown.map((b) => b.key)).not.toContain('model_context_window');
    expect(usage!.rawUsage).toEqual({
      threadId: 'thread-current',
      turnId: 'turn-current',
      tokenUsage: {
        last: {
          totalTokens: 15,
          inputTokens: 10,
          cachedInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: 0,
        },
      },
    });
  });
});

describe('accumulateCodexTokenUsage', () => {
  test('adds every request delta while retaining the newest context snapshot', () => {
    const first = captureCodexTokenUsage({
      tokenUsage: {
        last: {
          totalTokens: 160,
          inputTokens: 100,
          cachedInputTokens: 20,
          outputTokens: 30,
          reasoningOutputTokens: 10,
        },
        total: {
          totalTokens: 840,
          inputTokens: 500,
          cachedInputTokens: 100,
          outputTokens: 200,
          reasoningOutputTokens: 40,
        },
        modelContextWindow: 1000,
      },
    })!;
    const second = captureCodexTokenUsage({
      tokenUsage: {
        last: { totalTokens: 75, inputTokens: 50, cachedInputTokens: 5, outputTokens: 15, reasoningOutputTokens: 5 },
        total: {
          totalTokens: 915,
          inputTokens: 550,
          cachedInputTokens: 105,
          outputTokens: 215,
          reasoningOutputTokens: 45,
        },
        modelContextWindow: 2000,
      },
    })!;

    const total = accumulateCodexTokenUsage(first, second);
    expect(total.last).toEqual({
      totalTokens: 235,
      inputTokens: 150,
      cachedInputTokens: 25,
      outputTokens: 45,
      reasoningOutputTokens: 15,
    });
    expect(total.total?.totalTokens).toBe(915);
    expect(total.modelContextWindow).toBe(2000);
  });

  test('prices each request on its own so a long turn is not charged the long-context rate', () => {
    const request = () =>
      captureCodexTokenUsage({
        tokenUsage: {
          last: {
            totalTokens: 201_000,
            inputTokens: 200_000,
            cachedInputTokens: 180_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
          },
        },
      })!;
    const usage = buildCodexUsage('gpt-5.6-sol', accumulateCodexTokenUsage(request(), request()));
    expect(usage?.tokensIn).toBe(400_000);
    expect(usage?.costUsd).toBeCloseTo(0.44, 10);
  });
});
