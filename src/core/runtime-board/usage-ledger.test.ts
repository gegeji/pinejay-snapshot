import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { insertUsageTurn, type UsageTurnRow } from '../../shared/db/usage-turns.js';
import { USAGE_ACCOUNTING_CUTOVER_AT } from '../../shared/config.js';
import {
  queryUsageSeries,
  queryUsageSummary,
  queryUsageSessionTurns,
  queryUsageKpiRollup,
  parseSessionUsageQuery,
  parseUsageSeriesQuery,
} from './usage-ledger.js';
import { InvalidQueryError } from './queries.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let seq = 0;
function insert(overrides: Partial<UsageTurnRow> = {}): void {
  seq += 1;
  insertUsageTurn({
    usage_uuid: `u-${seq}`,
    created_at: '2026-07-02T04:00:00.000Z',
    agent_group_id: 'feed_intel',
    session_id: 'sess-1',
    turn_id: null,
    kind: 'chat',
    channel: 'telegram',
    provider: 'claude',
    model_id: 'claude-opus-4',
    tokens_in: 100,
    tokens_out: 50,
    cache_read_tokens: 20,
    cache_write_tokens: 4,
    cost_usd: 0.25,
    cost_estimated: 0,
    usage_json: null,
    ...overrides,
  });
}

beforeEach(() => {
  initMigratedTestDb();
  seq = 0;
});

afterEach(() => {
  closeDb();
});

describe('queryUsageSeries', () => {
  it('buckets by Asia/Shanghai day — a 23:00Z turn lands in the next local day', () => {
    insert({ created_at: '2026-07-02T15:00:00.000Z', tokens_in: 10, tokens_out: 1 });
    insert({ created_at: '2026-07-02T23:00:00.000Z', tokens_in: 20, tokens_out: 2 });
    const rows = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'agent_group',
    });
    const buckets = rows.map((r) => r.bucket);
    expect(buckets).toContain('2026-07-02');
    expect(buckets).toContain('2026-07-03');
    expect(rows.find((r) => r.bucket === '2026-07-02')?.tokensIn).toBe(10);
    expect(rows.find((r) => r.bucket === '2026-07-03')?.tokensIn).toBe(20);
  });

  it('collapses to month buckets under month granularity', () => {
    insert({ created_at: '2026-06-15T04:00:00.000Z', tokens_in: 30, tokens_out: 3 });
    insert({ created_at: '2026-07-01T04:00:00.000Z', tokens_in: 40, tokens_out: 4 });
    const rows = queryUsageSeries({
      granularity: 'month',
      from: '2026-06-01',
      to: '2026-07-31',
      groupBy: 'agent_group',
    });
    const byBucket = Object.fromEntries(rows.map((r) => [r.bucket, r.tokensIn]));
    expect(byBucket['2026-06']).toBe(30);
    expect(byBucket['2026-07']).toBe(40);
  });

  it('excludes rows outside the inclusive local-date window', () => {
    insert({ created_at: '2026-06-30T04:00:00.000Z' });
    insert({ created_at: '2026-07-02T04:00:00.000Z' });
    const rows = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-02',
      groupBy: 'agent_group',
    });
    expect(rows.map((r) => r.bucket)).toEqual(['2026-07-02']);
  });

  it('groups by each dimension and coalesces NULL keys to (unknown)', () => {
    insert({ provider: 'claude', model_id: 'claude-opus-4', kind: 'chat', tokens_in: 100 });
    insert({ provider: 'codex', model_id: 'gpt-5', kind: 'task', tokens_in: 200 });
    insert({ provider: null, model_id: null, kind: null, tokens_in: 5 });

    const byProvider = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'provider',
    });
    const provKeys = byProvider.map((r) => r.key).sort();
    expect(provKeys).toEqual(['(unknown)', 'claude', 'codex']);

    const byModel = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'model',
    });
    expect(byModel.map((r) => r.key).sort()).toEqual(['(unknown)', 'claude-opus-4', 'gpt-5']);

    const byKind = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'kind',
    });
    expect(byKind.map((r) => r.key).sort()).toEqual(['(unknown)', 'chat', 'task']);
  });

  it('sums only cost_estimated=1 rows into estimatedCostUsd', () => {
    insert({ cost_usd: 1.0, cost_estimated: 0 });
    insert({ cost_usd: 0.4, cost_estimated: 1 });
    const rows = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'agent_group',
    });
    const r = rows[0];
    expect(r.costUsd).toBeCloseTo(1.4, 6);
    expect(r.estimatedCostUsd).toBeCloseTo(0.4, 6);
  });

  it('aggregates cache counters and preserves per-field/cost reporting coverage', () => {
    insert({
      cache_read_tokens: 80,
      cache_write_tokens: 10,
      cost_usd: 0.2,
    });
    insert({
      cache_read_tokens: 40,
      cache_write_tokens: null,
      cost_usd: null,
    });
    const [result] = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'agent_group',
    });

    expect(result.cacheReadTokens).toBe(120);
    expect(result.cacheWriteTokens).toBe(10);
    expect(result.cacheReadKnownTurns).toBe(2);
    expect(result.cacheWriteKnownTurns).toBe(1);
    expect(result.costKnownTurns).toBe(1);
    expect(result.unpricedTurns).toBe(1);
    expect(result.turns).toBe(2);
  });

  it('counts unpriced turns instead of folding them into a zero cost', () => {
    insert({ provider: 'codex', model_id: 'gpt-7-unlisted', cost_usd: null, cost_estimated: 1 });
    insert({ provider: 'codex', model_id: 'gpt-7-unlisted', cost_usd: null, cost_estimated: 1 });
    insert({ provider: 'codex', model_id: 'gpt-6.1-sol', cost_usd: 0.3, cost_estimated: 1 });
    const byModel = queryUsageSeries({ granularity: 'day', from: '2026-07-01', to: '2026-07-03', groupBy: 'model' });
    const unlisted = byModel.find((r) => r.key === 'gpt-7-unlisted');
    expect(unlisted?.unpricedTurns).toBe(2);
    expect(unlisted?.costKnownTurns).toBe(0);
    expect(byModel.find((r) => r.key === 'gpt-6.1-sol')?.unpricedTurns).toBe(0);
    const [byGroup] = queryUsageSeries({
      granularity: 'day',
      from: '2026-07-01',
      to: '2026-07-03',
      groupBy: 'agent_group',
    });
    expect(byGroup.unpricedTurns).toBe(2);
    const summary = queryUsageSummary({ nowMs: Date.parse('2026-07-02T04:00:00.000Z') });
    expect(summary.today.unpricedTurns).toBe(2);
    expect(summary.today.costKnownTurns).toBe(1);
  });
});

describe('queryUsageSummary', () => {
  const nowMs = Date.parse('2026-07-02T04:00:00.000Z');

  it('splits today / last-7d / this-month / all-time on the Shanghai calendar', () => {
    insert({ created_at: '2026-07-02T04:00:00.000Z', tokens_in: 100 });
    insert({ created_at: '2026-06-28T04:00:00.000Z', tokens_in: 200 });
    insert({ created_at: '2026-05-01T04:00:00.000Z', tokens_in: 400 });

    const s = queryUsageSummary({ nowMs });
    expect(s.today.turnCount).toBe(1);
    expect(s.today.tokensIn).toBe(100);
    expect(s.today.cacheReadTokens).toBe(20);
    expect(s.today.cacheWriteTokens).toBe(4);
    expect(s.today.cacheReadKnownTurns).toBe(1);
    expect(s.last7d.turnCount).toBe(2);
    expect(s.last7d.tokensIn).toBe(300);
    expect(s.thisMonth.turnCount).toBe(1);
    expect(s.thisMonth.tokensIn).toBe(100);
    expect(s.allTime.turnCount).toBe(3);
    expect(s.allTime.tokensIn).toBe(700);
    expect(s.usageAccountingCutoverAt).toBe(USAGE_ACCOUNTING_CUTOVER_AT);
    expect(s.hasPreCutoverTurns).toBe(true);
    expect(s.today.hasPreCutoverTurns).toBe(true);
    expect(s.last7d.hasPreCutoverTurns).toBe(true);
    expect(s.thisMonth.hasPreCutoverTurns).toBe(true);
  });

  it('reports costKnown=false when no row in the window carried a cost', () => {
    insert({ created_at: '2026-07-02T04:00:00.000Z', cost_usd: null });
    const s = queryUsageSummary({ nowMs });
    expect(s.today.costKnown).toBe(false);
    expect(s.today.costUsd).toBe(0);
  });
});

describe('queryUsageSessionTurns', () => {
  it('preserves every model in one usage UUID without duplicating its totals', () => {
    insert({
      session_id: 'multi',
      turn_id: 'host-multi',
      model_id: 'claude-opus-5-5',
      tokens_in: 110,
      tokens_out: 11,
      cost_usd: 1,
      usage_json: JSON.stringify({
        rawUsage: {
          modelUsage: {
            'claude-opus-5-5': { inputTokens: 100, outputTokens: 10, costUSD: 0.9 },
            'claude-haiku-secondary': { inputTokens: 10, outputTokens: 1, costUSD: 0.1 },
          },
        },
      }),
    });
    insert({ session_id: 'other', model_id: 'other-model' });
    const result = queryUsageSessionTurns('multi');
    expect(result.readError).toBeNull();
    expect(result.turns).toHaveLength(1);
    expect(result.turns[0].modelIds).toEqual(['claude-haiku-secondary', 'claude-opus-5-5']);
    expect(result.turns[0]).toMatchObject({ tokensIn: 110, cacheReadTokens: 20, cacheWriteTokens: 4 });
    expect(result.total).toMatchObject({ tokensIn: 110, tokensOut: 11, costUsd: 1, turnCount: 1 });
    expect(queryUsageSessionTurns('other').turns[0].modelIds).toEqual(['other-model']);
  });

  it('returns per-turn rows oldest-first with parsed breakdown and folded total', () => {
    insert({
      session_id: 'S',
      turn_id: 't1',
      created_at: '2026-07-02T01:00:00.000Z',
      provider: 'claude',
      tokens_in: 100,
      tokens_out: 40,
      cost_usd: 0.25,
      cost_estimated: 0,
      usage_json: '{"provider":"claude","breakdown":[{"key":"input","label":"Input","value":100}]}',
    });
    insert({
      session_id: 'S',
      turn_id: null,
      created_at: '2026-07-02T02:00:00.000Z',
      provider: 'codex',
      tokens_in: 200,
      tokens_out: 60,
      cost_usd: 0.1,
      cost_estimated: 1,
      usage_json: null,
    });
    insert({ session_id: 'OTHER', tokens_in: 999 });

    const res = queryUsageSessionTurns('S');
    expect(res.readError).toBeNull();
    expect(res.turns).toHaveLength(2);
    expect(res.turns[0].turnId).toBe('t1');
    expect(res.turns[0].breakdown).toEqual([{ key: 'input', label: 'Input', value: 100 }]);
    expect(res.turns[1].turnId).toBeNull();
    expect(res.turns[1].provider).toBe('codex');
    expect(res.total.tokensIn).toBe(300);
    expect(res.total.tokensOut).toBe(100);
    expect(res.total.costUsd).toBeCloseTo(0.35, 6);
    expect(res.total.costEstimated).toBe(true);
    expect(res.total.turnCount).toBe(2);
  });
});

describe('queryUsageSessionTurns paging', () => {
  function seedSession(count: number): void {
    for (let index = 0; index < count; index += 1) {
      insert({
        session_id: 'paged',
        turn_id: `turn-${index}`,
        created_at: new Date(Date.UTC(2026, 6, 2, 0, Math.floor(index / 2))).toISOString(),
        tokens_in: index + 1,
        tokens_out: 1,
        cost_usd: index % 3 === 0 ? null : 0.01,
        cost_estimated: index === 4 ? 1 : 0,
      });
    }
  }

  it('returns the newest page oldest-first and walks back without gaps or repeats', () => {
    seedSession(7);
    const first = queryUsageSessionTurns('paged', parseSessionUsageQuery(new URLSearchParams({ limit: '3' })));
    expect(first.turns.map((turn) => turn.turnId)).toEqual(['turn-4', 'turn-5', 'turn-6']);
    expect(first.hasMore).toBe(true);

    const second = queryUsageSessionTurns(
      'paged',
      parseSessionUsageQuery(new URLSearchParams({ limit: '3', cursor: first.nextCursor! })),
    );
    expect(second.turns.map((turn) => turn.turnId)).toEqual(['turn-1', 'turn-2', 'turn-3']);
    const third = queryUsageSessionTurns(
      'paged',
      parseSessionUsageQuery(new URLSearchParams({ limit: '3', cursor: second.nextCursor! })),
    );
    expect(third.turns.map((turn) => turn.turnId)).toEqual(['turn-0']);
    expect(third.hasMore).toBe(false);
    expect(third.nextCursor).toBeNull();
  });

  it('totals every row of the session whatever the page', () => {
    seedSession(7);
    const page = queryUsageSessionTurns('paged', parseSessionUsageQuery(new URLSearchParams({ limit: '2' })));
    const everything = queryUsageSessionTurns('paged', parseSessionUsageQuery(new URLSearchParams({ limit: '1000' })));
    expect(everything.turns).toHaveLength(7);
    let tokensIn = 0;
    let costUsd = 0;
    for (const turn of everything.turns) {
      tokensIn += turn.tokensIn ?? 0;
      costUsd += turn.costUsd ?? 0;
    }
    expect(page.total).toEqual(everything.total);
    expect(page.total).toMatchObject({ tokensIn, tokensOut: 7, turnCount: 7, costEstimated: true });
    expect(page.total.costUsd).toBeCloseTo(costUsd, 9);
  });

  it('reports no cost when no row of the session has a known cost', () => {
    insert({ session_id: 'unpriced', cost_usd: null, cost_estimated: 1 });
    expect(queryUsageSessionTurns('unpriced').total).toMatchObject({ costUsd: null, costEstimated: false });
  });

  it('defaults to 200 rows, caps the limit at 1000 and rejects malformed input', () => {
    expect(parseSessionUsageQuery(new URLSearchParams())).toEqual({ limit: 200, before: null });
    expect(parseSessionUsageQuery(new URLSearchParams({ limit: '5000' })).limit).toBe(1000);
    expect(() => parseSessionUsageQuery(new URLSearchParams({ limit: '0' }))).toThrow(InvalidQueryError);
    expect(() => parseSessionUsageQuery(new URLSearchParams({ limit: '2.5' }))).toThrow(InvalidQueryError);
    expect(() => parseSessionUsageQuery(new URLSearchParams({ cursor: 'not-a-cursor' }))).toThrow(InvalidQueryError);
    const foreign = Buffer.from(JSON.stringify({ v: 2, sortTime: 1, id: 'x' })).toString('base64url');
    expect(() => parseSessionUsageQuery(new URLSearchParams({ cursor: foreign }))).toThrow(InvalidQueryError);
  });
});

describe('queryUsageKpiRollup', () => {
  const nowMs = Date.parse('2026-07-02T12:00:00.000Z');

  it('rolls up the 24h window grouped by agent_group, ordered by token volume', () => {
    insert({
      agent_group_id: 'hermes_agent',
      created_at: '2026-07-02T02:00:00.000Z',
      tokens_in: 300,
      tokens_out: 100,
      cost_usd: 0.2,
      cost_estimated: 1,
    });
    insert({
      agent_group_id: 'feed_intel',
      created_at: '2026-07-02T06:00:00.000Z',
      tokens_in: 100,
      tokens_out: 50,
      cost_usd: 0.5,
      cost_estimated: 0,
    });
    insert({
      agent_group_id: 'qa',
      created_at: '2026-06-30T00:00:00.000Z',
      tokens_in: 9999,
    });

    const r = queryUsageKpiRollup({ nowMs });
    expect(r.windowHours).toBe(24);
    expect(r.readError).toBeNull();
    expect(r.total.tokensIn).toBe(400);
    expect(r.total.tokensOut).toBe(150);
    expect(r.total.costUsd).toBeCloseTo(0.7, 6);
    expect(r.total.estimatedCostUsd).toBeCloseTo(0.2, 6);
    expect(r.total.costKnown).toBe(true);
    expect(r.byActor.map((a) => a.actor)).toEqual(['hermes_agent', 'feed_intel']);
    expect(r.byActor[0].tokensIn).toBe(300);
  });

  it('self-degrades to an empty rollup with readError when the DB is unavailable', () => {
    closeDb();
    const r = queryUsageKpiRollup({ nowMs });
    expect(r.total.turnCount).toBe(0);
    expect(r.byActor).toEqual([]);
    expect(r.readError).not.toBeNull();
  });
});

describe('parseUsageSeriesQuery', () => {
  const ok = new URLSearchParams({
    granularity: 'day',
    from: '2026-06-01',
    to: '2026-07-02',
    groupBy: 'agent_group',
  });

  it('parses valid params and defaults granularity/groupBy', () => {
    expect(parseUsageSeriesQuery(ok)).toEqual({
      granularity: 'day',
      from: '2026-06-01',
      to: '2026-07-02',
      groupBy: 'agent_group',
    });
    const defaulted = new URLSearchParams({ from: '2026-06-01', to: '2026-06-02' });
    expect(parseUsageSeriesQuery(defaulted)).toEqual({
      granularity: 'day',
      from: '2026-06-01',
      to: '2026-06-02',
      groupBy: 'agent_group',
    });
  });

  it('rejects bad granularity / groupBy / date shape / inverted range', () => {
    expect(() =>
      parseUsageSeriesQuery(new URLSearchParams({ granularity: 'week', from: '2026-06-01', to: '2026-06-02' })),
    ).toThrow(InvalidQueryError);
    expect(() =>
      parseUsageSeriesQuery(new URLSearchParams({ groupBy: 'session', from: '2026-06-01', to: '2026-06-02' })),
    ).toThrow(InvalidQueryError);
    expect(() => parseUsageSeriesQuery(new URLSearchParams({ from: '2026/06/01', to: '2026-06-02' }))).toThrow(
      InvalidQueryError,
    );
    expect(() => parseUsageSeriesQuery(new URLSearchParams({ from: '2026-07-02', to: '2026-06-01' }))).toThrow(
      InvalidQueryError,
    );
  });
});

describe('usage series grouped by model', () => {
  function splitUsageJson(entries: Record<string, { in: number; out: number; cost: number }>): string {
    return JSON.stringify({
      provider: 'claude',
      rawUsage: {
        modelUsage: Object.fromEntries(
          Object.entries(entries).map(([id, e]) => [
            id,
            {
              inputTokens: e.in,
              outputTokens: e.out,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: e.cost,
            },
          ]),
        ),
      },
    });
  }

  it('splits a two-model turn into exact per-model rows summing to the turn cost', () => {
    insert({
      model_id: 'claude-sonnet-4-6',
      tokens_in: 1000,
      tokens_out: 100,
      cost_usd: 3,
      usage_json: splitUsageJson({
        'claude-sonnet-4-6': { in: 900, out: 90, cost: 2.7 },
        'claude-haiku-4-5': { in: 100, out: 10, cost: 0.3 },
      }),
    });

    const rows = queryUsageSeries({ from: '2026-07-01', to: '2026-07-31', granularity: 'day', groupBy: 'model' });

    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey['claude-sonnet-4-6'].costUsd).toBeCloseTo(2.7);
    expect(byKey['claude-haiku-4-5'].costUsd).toBeCloseTo(0.3);
    expect(byKey['claude-sonnet-4-6'].costUsd + byKey['claude-haiku-4-5'].costUsd).toBeCloseTo(3);
    expect(byKey['claude-sonnet-4-6'].turns).toBe(1);
    expect(byKey['claude-haiku-4-5'].turns).toBe(1);
  });

  it('keeps a turn with no reported split on its parent model id', () => {
    insert({ model_id: 'gpt-5.6-terra', cost_usd: 0.02, usage_json: null });

    const rows = queryUsageSeries({ from: '2026-07-01', to: '2026-07-31', granularity: 'day', groupBy: 'model' });

    expect(rows.map((r) => r.key)).toEqual(['gpt-5.6-terra']);
    expect(rows[0].turns).toBe(1);
    expect(rows[0].costUsd).toBeCloseTo(0.02);
  });

  it('never double-counts a turn across the exact and approximate arms', () => {
    insert({
      model_id: 'claude-sonnet-4-6',
      tokens_in: 1000,
      cost_usd: 3,
      usage_json: splitUsageJson({
        'claude-sonnet-4-6': { in: 900, out: 90, cost: 2.7 },
        'claude-haiku-4-5': { in: 100, out: 10, cost: 0.3 },
      }),
    });
    insert({ model_id: 'gpt-5.6-terra', tokens_in: 10, cost_usd: 0.02, usage_json: null });

    const rows = queryUsageSeries({ from: '2026-07-01', to: '2026-07-31', granularity: 'day', groupBy: 'model' });

    expect(rows.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(3.02);
    expect(new Set(rows.map((r) => r.key)).size).toBe(3);
  });
});
