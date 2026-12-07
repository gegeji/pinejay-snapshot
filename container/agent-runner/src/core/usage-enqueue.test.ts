import { describe, it, expect } from 'bun:test';

import { enqueueUsageRecord, type UsageLedgerRow } from './usage-enqueue.js';
import type { ProviderUsage } from '../shared/providers/types.js';

function captor() {
  const calls: UsageLedgerRow[] = [];
  const enqueue = (row: UsageLedgerRow): string => {
    calls.push(row);
    return `out-${calls.length}`;
  };
  return { calls, enqueue };
}

const ctx = () => ({ agentGroupId: 'feed_intel', sessionId: 'sess-9' });

function claudeUsage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    provider: 'claude',
    tokensIn: 1200,
    tokensOut: 340,
    costUsd: 0.031,
    costEstimated: false,
    breakdown: [
      { key: 'input_tokens', label: 'Input', value: 900 },
      { key: 'cache_read_input_tokens', label: 'Cache read', value: 250 },
      { key: 'cache_creation_input_tokens', label: 'Cache write', value: 50 },
    ],
    modelId: 'claude-opus-4',
    ...overrides,
  };
}

function codexUsage(overrides: Partial<ProviderUsage> = {}): ProviderUsage {
  return {
    provider: 'codex',
    tokensIn: 800,
    tokensOut: 200,
    costUsd: 0.004,
    costEstimated: true,
    breakdown: [{ key: 'cached_input_tokens', label: 'Cached input', value: 600 }],
    modelId: 'gpt-5-codex',
    ...overrides,
  };
}

function decode(row: UsageLedgerRow): UsageLedgerRow {
  return row;
}

describe('enqueueUsageRecord', () => {
  it('forwards a cumulative snapshot with its provider session for the host to subtract', () => {
    const { calls, enqueue } = captor();
    enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-10-20T10:00:00.000Z',
        turn_id: null,
        kind: 'chat',
        channel: null,
        usage: claudeUsage({ cumulative: true, providerSessionId: 'sdk-session-1' }),
      },
      { enqueue, context: ctx },
    );
    const row = decode(calls[0]);
    expect(row.cumulative).toBe(1);
    expect(row.provider_session_id).toBe('sdk-session-1');
    expect(row.tokens_in).toBe(1200);
    expect(row.cost_usd).toBe(0.031);
    expect(JSON.parse(row.usage_json ?? '{}').cumulative).toBe(true);
  });

  it('marks non-cumulative usage (codex) as such', () => {
    const { calls, enqueue } = captor();
    enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-10-20T10:00:00.000Z',
        turn_id: null,
        kind: 'chat',
        channel: null,
        usage: codexUsage(),
      },
      { enqueue, context: ctx },
    );
    const row = decode(calls[0]);
    expect(row.cumulative).toBe(0);
    expect(row.provider_session_id).toBeNull();
  });

  it('enqueues a usage_record row for a claude turn (chronicle group carries turn_id)', () => {
    const { calls, enqueue } = captor();
    const id = enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: 'turn-77',
        kind: 'chat',
        channel: 'telegram',
        usage: claudeUsage(),
      },
      { enqueue, context: ctx },
    );

    expect(id).toBe('out-1');
    expect(calls).toHaveLength(1);

    const row = decode(calls[0]);
    expect(row.agent_group_id).toBe('feed_intel');
    expect(row.session_id).toBe('sess-9');
    expect(row.turn_id).toBe('turn-77');
    expect(row.kind).toBe('chat');
    expect(row.channel).toBe('telegram');
    expect(row.provider).toBe('claude');
    expect(row.model_id).toBe('claude-opus-4');
    expect(row.tokens_in).toBe(1200);
    expect(row.tokens_out).toBe(340);
    expect(row.cache_read_tokens).toBe(250);
    expect(row.cache_write_tokens).toBe(50);
    expect(row.cost_usd).toBe(0.031);
    expect(row.cost_estimated).toBe(0);
    expect(row.created_at).toBe('2026-07-02T10:00:00.000Z');
    expect(typeof row.usage_uuid).toBe('string');
    expect(row.usage_uuid.length).toBeGreaterThan(0);
    expect(JSON.parse(row.usage_json ?? '{}').provider).toBe('claude');
  });

  it('marks cost_estimated=1 for a codex turn and leaves turn_id null for a non-chronicle group', () => {
    const { calls, enqueue } = captor();
    enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: null,
        kind: 'task',
        channel: null,
        usage: codexUsage(),
      },
      { enqueue, context: ctx },
    );
    const row = decode(calls[0]);
    expect(row.turn_id).toBeNull();
    expect(row.channel).toBeNull();
    expect(row.provider).toBe('codex');
    expect(row.cache_read_tokens).toBe(600);
    expect(row.cache_write_tokens).toBeNull();
    expect(row.cost_estimated).toBe(1);
  });

  it('persists the complete provider-native usage envelope in usage_json', () => {
    const { calls, enqueue } = captor();
    const rawUsage = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: {
        last: { totalTokens: 20, inputTokens: 10, cachedInputTokens: 5, outputTokens: 8, reasoningOutputTokens: 2 },
        total: {
          totalTokens: 100,
          inputTokens: 70,
          cachedInputTokens: 50,
          outputTokens: 20,
          reasoningOutputTokens: 10,
        },
        modelContextWindow: 400_000,
        futureEnvelopeField: true,
      },
    };
    enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: null,
        kind: null,
        channel: null,
        usage: codexUsage({ rawUsage }),
      },
      { enqueue, context: ctx },
    );

    expect(JSON.parse(decode(calls[0]).usage_json ?? '{}').rawUsage).toEqual(rawUsage);
  });

  it('drops oversized rawUsage without corrupting the normalized JSON envelope', () => {
    const { calls, enqueue } = captor();
    enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: null,
        kind: null,
        channel: null,
        usage: codexUsage({ rawUsage: { oversized: 'x'.repeat(12 * 1024) } }),
      },
      { enqueue, context: ctx },
    );

    const raw = decode(calls[0]).usage_json ?? '';
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.rawUsage).toBeUndefined();
    expect(parsed.rawUsageTruncated).toBe(true);
    expect(parsed.breakdown).toEqual([{ key: 'cached_input_tokens', label: 'Cached input', value: 600 }]);
  });

  it("keeps a cumulative snapshot's model counters and baseline when rawUsage is oversized", () => {
    const { calls, enqueue } = captor();
    const counters = {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 50,
      costUSD: 0.2,
    };
    enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: null,
        kind: null,
        channel: null,
        usage: claudeUsage({
          cumulative: true,
          providerSessionId: 'sdk-1',
          rawUsage: {
            modelUsage: { 'claude-opus-4': { ...counters, costBasis: 'list', padding: 'x'.repeat(12 * 1024) } },
          },
          cumulativeBaseline: { source: 'cost-state', costUsd: 0.1, models: {}, tokensSinceSplit: null },
        }),
      },
      { enqueue, context: ctx },
    );
    const raw = decode(calls[0]).usage_json ?? '';
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    const parsed = JSON.parse(raw) as Record<string, any>;
    expect(parsed.rawUsageTruncated).toBe(true);
    expect(parsed.rawUsage.modelUsage['claude-opus-4']).toEqual({ ...counters, costBasis: 'list' });
    expect(parsed.cumulativeBaseline.source).toBe('cost-state');
  });

  it('skips (no enqueue) when the provider reported no usage', () => {
    const { calls, enqueue } = captor();
    const id = enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: 'turn-1',
        kind: 'chat',
        channel: 'telegram',
        usage: null,
      },
      { enqueue, context: ctx },
    );
    expect(id).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('records an errored turn when usage IS present (outcome does not gate)', () => {
    const { calls, enqueue } = captor();
    enqueueUsageRecord(
      {
        outcome: 'error',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: null,
        kind: 'chat',
        channel: 'telegram',
        usage: claudeUsage(),
      },
      { enqueue, context: ctx },
    );
    expect(calls).toHaveLength(1);
    expect(decode(calls[0]).provider).toBe('claude');
  });

  it('swallows an enqueue throw and returns null (accounting never blocks a turn)', () => {
    const throwing = (): string => {
      throw new Error('outbound.db locked');
    };
    const id = enqueueUsageRecord(
      {
        outcome: 'completed',
        completed_at: '2026-07-02T10:00:00.000Z',
        turn_id: null,
        kind: 'chat',
        channel: null,
        usage: claudeUsage(),
      },
      { enqueue: throwing, context: ctx },
    );
    expect(id).toBeNull();
  });
});
