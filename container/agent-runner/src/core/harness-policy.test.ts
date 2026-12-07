import { describe, expect, it } from 'bun:test';

import { buildVerificationInstructions, normalizeHarnessPolicy } from './harness-policy.js';

describe('normalizeHarnessPolicy', () => {
  it('defaults qa-like agents to strict verification when configured', () => {
    const policy = normalizeHarnessPolicy({
      verification: { mode: 'strict', triggers: ['proper_noun', 'user_correction'] },
    });

    expect(policy.verification.mode).toBe('strict');
    expect(policy.verification.triggers).toContain('user_correction');
  });

  it('defaults missing policy to balanced safe values', () => {
    const policy = normalizeHarnessPolicy(undefined);
    expect(policy.verification.mode).toBe('balanced');
    expect(policy.recording.mode).toBe('llm');
  });

  it('defaults contextBudget to the large-tool-output-store thresholds (not the old whole-conversation numbers)', () => {
    const policy = normalizeHarnessPolicy(undefined);
    expect(policy.contextBudget.softTokens).toBe(8000);
    expect(policy.contextBudget.hardTokens).toBe(24000);
    expect(policy.contextBudget.compression).toBe('provider-default');
  });

  it('lets a container.json override contextBudget per agent group', () => {
    const policy = normalizeHarnessPolicy({ contextBudget: { softTokens: 500, hardTokens: 1500 } });
    expect(policy.contextBudget.softTokens).toBe(500);
    expect(policy.contextBudget.hardTokens).toBe(1500);
  });

  it('builds strict verification instructions for user correction and low-confidence names', () => {
    const text = buildVerificationInstructions(
      normalizeHarnessPolicy({
        verification: { mode: 'strict', triggers: ['user_correction', 'low_confidence_transliteration'] },
      }),
    );

    expect(text).toContain('Do not make a confident factual claim');
    expect(text).toContain('user correction');
    expect(text).toContain('low-confidence transliteration');
  });
});
