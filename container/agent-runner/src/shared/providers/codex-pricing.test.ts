import { describe, expect, test } from 'bun:test';

import { CODEX_PRICE_CATALOG, CODEX_PRICE_CATALOG_VERIFIED_ON, estimateCodexCostUsd } from './codex-pricing.js';

describe('estimateCodexCostUsd', () => {
  test('returns null for an unknown model (no fabricated cost)', () => {
    expect(
      estimateCodexCostUsd('some-unknown-model-xyz', {
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 1000,
        reasoningOutputTokens: 0,
      }),
    ).toBeNull();
  });

  test('bills cached input at the cheaper cached rate (split, not double-counted)', () => {
    const cost = estimateCodexCostUsd('gpt-5.5', {
      inputTokens: 100_000,
      cachedInputTokens: 40_000,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
    expect(cost).toBeCloseTo(0.32, 6);
  });

  test('bills reasoning only through output tokens, which already include it', () => {
    const cost = estimateCodexCostUsd('gpt-5.5', {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 500_000,
      reasoningOutputTokens: 300_000,
    });
    expect(cost).toBeCloseTo(15.0, 6);
  });

  test('prices gpt-5.6-terra at its published rate, not the old gpt-5.6 placeholder', () => {
    const cost = estimateCodexCostUsd('gpt-5.6-terra', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
    expect(cost).toBeCloseTo(0.25, 6);
  });

  test('uses the published long-context rate for eligible models', () => {
    const cost = estimateCodexCostUsd('gpt-5.6-terra', {
      inputTokens: 300_000,
      cachedInputTokens: 50_000,
      outputTokens: 100_000,
      reasoningOutputTokens: 0,
    });
    expect(cost).toBeCloseTo(3.525, 6);
  });

  test('prices GPT-6 Sol and Luna at their published standard and long-context rates', () => {
    const short = { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 100_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6-sol', short)).toBeCloseTo(1.2, 6);
    expect(estimateCodexCostUsd('gpt-6-luna', short)).toBeCloseTo(0.06, 6);
    const long = { inputTokens: 300_000, cachedInputTokens: 50_000, outputTokens: 100_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6-sol', long)).toBeCloseTo(2.52, 6);
    expect(estimateCodexCostUsd('gpt-6-luna', long)).toBeCloseTo(0.126, 6);
  });

  test('prices gpt-6.1-sol at its own published rate, not the gpt-6-sol card', () => {
    const short = { inputTokens: 100_000, cachedInputTokens: 50_000, outputTokens: 10_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6.1-sol', short)).toBeCloseTo(0.1 + 0.005 + 0.1, 6);
    const long = { inputTokens: 300_000, cachedInputTokens: 50_000, outputTokens: 10_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6.1-sol', long)).toBeCloseTo(1.0 + 0.01 + 0.15, 6);
    const plain = { inputTokens: 100_000, cachedInputTokens: 0, outputTokens: 10_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6-astra', plain)).toBeCloseTo(1.0 + 0.5, 6);
    expect(estimateCodexCostUsd('gpt-6.1-luna', plain)).toBeNull();
  });

  test('prices gpt-6.2-sol at the published Sol rate', () => {
    const short = { inputTokens: 100_000, cachedInputTokens: 50_000, outputTokens: 10_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6.2-sol', short)).toBeCloseTo(0.1 + 0.005 + 0.1, 6);
    const long = { inputTokens: 300_000, cachedInputTokens: 50_000, outputTokens: 10_000, reasoningOutputTokens: 0 };
    expect(estimateCodexCostUsd('gpt-6.2-sol', long)).toBeCloseTo(1.0 + 0.01 + 0.15, 6);
  });

  test('keeps cache-read and cache-write prices separately in the catalog', () => {
    const terra = CODEX_PRICE_CATALOG.find((card) => card.prefix === 'gpt-5.6-terra');
    expect(CODEX_PRICE_CATALOG_VERIFIED_ON).toBe('2026-11-28');
    expect(terra?.standard).toEqual({ input: 2.5, cacheRead: 0.25, cacheWrite: 3.125, output: 15 });
    expect(terra?.longContext).toEqual({ input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 22.5 });
  });

  test('prices gpt-5.4 at the mid-tier rate below the long-context threshold', () => {
    const cost = estimateCodexCostUsd('gpt-5.4', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
    expect(cost).toBeCloseTo(0.25, 6);
  });

  test('longest-prefix wins: gpt-5.5-pro resolves to the pro rate, not gpt-5.5', () => {
    const cost = estimateCodexCostUsd('gpt-5.5-pro', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
    expect(cost).toBeCloseTo(3.0, 6);
  });

  test('a -codex suffix falls back to its base family prefix (gpt-5.5)', () => {
    const cost = estimateCodexCostUsd('gpt-5.5-codex', {
      inputTokens: 100_000,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    });
    expect(cost).toBeCloseTo(0.5, 6);
  });
});
