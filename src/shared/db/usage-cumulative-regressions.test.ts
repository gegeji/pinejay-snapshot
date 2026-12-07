import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb, getDb } from './index.js';
import { insertUsageTurn, type UsageTurnRow } from './usage-turns.js';
import { diffUsageSnapshots } from '../contracts/shared/usage-cumulative.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

type M = [number, number, number, number, number];

interface Baseline {
  source: 'none' | 'cost-state' | 'previous-result';
  models?: Record<string, M>;
  costUsd?: number | null;
  tokensSinceSplit?: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
}

function modelUsage(models: Record<string, M>, basis: Record<string, string> = {}) {
  return Object.fromEntries(
    Object.entries(models).map(([id, m]) => [
      id,
      {
        inputTokens: m[0],
        cacheReadInputTokens: m[1],
        cacheCreationInputTokens: m[2],
        outputTokens: m[3],
        costUSD: m[4],
        ...(basis[id] ? { costBasis: basis[id] } : {}),
      },
    ]),
  );
}

const sumOf = (models: Record<string, M>) =>
  Object.values(models).reduce((a, m) => a.map((v, i) => v + m[i]) as M, [0, 0, 0, 0, 0] as M);

function snap(
  uuid: string,
  at: string,
  models: Record<string, M> | null,
  baseline: Baseline | undefined,
  o: { topUsage?: M; cost?: number; basis?: Record<string, string>; session?: string } = {},
): UsageTurnRow {
  const t = sumOf(models ?? {});
  const tok = models ? t : (o.topUsage ?? [0, 0, 0, 0, 0]);
  const c = o.cost ?? t[4];
  const cumulativeBaseline = baseline && {
    source: baseline.source,
    costUsd: baseline.costUsd ?? (baseline.models ? sumOf(baseline.models)[4] : null),
    models: modelUsage(baseline.models ?? {}),
    tokensSinceSplit: baseline.tokensSinceSplit ?? null,
  };
  return {
    usage_uuid: uuid,
    created_at: at,
    agent_group_id: 'g',
    session_id: 'host-1',
    turn_id: null,
    kind: 'chat',
    channel: null,
    provider: 'claude',
    model_id: 'claude-opus',
    tokens_in: tok[0] + tok[1] + tok[2],
    tokens_out: tok[3],
    cache_read_tokens: tok[1],
    cache_write_tokens: tok[2],
    cost_usd: c,
    cost_estimated: 0,
    provider_session_id: o.session ?? 'sdk-1',
    cumulative: 1,
    usage_json: JSON.stringify({
      provider: 'claude',
      tokensIn: tok[0] + tok[1] + tok[2],
      tokensOut: tok[3],
      costUsd: c,
      breakdown: [
        { key: 'input_tokens', value: tok[0] },
        { key: 'cache_read_input_tokens', value: tok[1] },
        { key: 'cache_creation_input_tokens', value: tok[2] },
        { key: 'output_tokens', value: tok[3] },
      ],
      rawUsage: models ? { modelUsage: modelUsage(models, o.basis) } : undefined,
      cumulative: true,
      providerSessionId: o.session ?? 'sdk-1',
      ...(cumulativeBaseline ? { cumulativeBaseline } : {}),
    }),
  };
}

const totals = () =>
  getDb()
    .prepare(
      'SELECT COALESCE(SUM(cost_usd),0) c, COALESCE(SUM(tokens_in),0) ti, COALESCE(SUM(tokens_out),0) tout, COUNT(*) n FROM usage_turns',
    )
    .get() as { c: number; ti: number; tout: number; n: number };
const rows = () =>
  getDb()
    .prepare('SELECT usage_uuid, tokens_in, tokens_out, cost_usd FROM usage_turns ORDER BY created_at')
    .all() as Array<{
    usage_uuid: string;
    tokens_in: number;
    tokens_out: number;
    cost_usd: number | null;
  }>;

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('cumulative snapshots against the reported baseline', () => {
  it('resume with cost-state (Claude Code 2.1.284+): the first result carries earlier turns and is differenced', () => {
    insertUsageTurn(snap('q1', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.3] }, { source: 'none' }));
    insertUsageTurn(
      snap(
        'q2',
        '2026-10-20T02:00:00Z',
        { opus: [20, 2000, 200, 20, 0.6] },
        { source: 'cost-state', models: { opus: [10, 1000, 100, 10, 0.3] } },
      ),
    );
    expect(rows().map((r) => r.tokens_in)).toEqual([1110, 1110]);
    expect(totals().c).toBeCloseTo(0.6, 9);
  });

  it('resume without cost-state (older Claude Code, killed process): the result is this turn alone', () => {
    insertUsageTurn(snap('r1', '2026-10-21T01:00:00Z', { opus: [3, 18_000, 12_000, 4, 0.09] }, { source: 'none' }));
    insertUsageTurn(
      snap('r2', '2026-10-21T01:05:00Z', { opus: [10, 18_100, 12_751, 6, 0.017367] }, { source: 'none' }),
    );
    const r = rows();
    expect(r[1].tokens_in).toBe(30_861);
    expect(r[1].tokens_out).toBe(6);
    expect(r[1].cost_usd).toBeCloseTo(0.017367, 9);
  });

  it('a killed process leaves the older cost-state; the next query continues from it without double counting', () => {
    insertUsageTurn(snap('a', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.5] }, { source: 'none' }));
    insertUsageTurn(
      snap(
        'b',
        '2026-10-20T02:00:00Z',
        { opus: [15, 1500, 150, 15, 0.8] },
        { source: 'cost-state', models: { opus: [10, 1000, 100, 10, 0.5] } },
      ),
    );
    insertUsageTurn(
      snap(
        'c',
        '2026-10-20T03:00:00Z',
        { opus: [13, 1300, 130, 13, 0.7] },
        { source: 'cost-state', models: { opus: [10, 1000, 100, 10, 0.5] } },
      ),
    );
    expect(totals().c).toBeCloseTo(1.0, 9);
    expect(rows().map((r) => r.tokens_in)).toEqual([1110, 555, 333]);
  });

  it('several results of one query continue from the previous result', () => {
    insertUsageTurn(snap('t1', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.3] }, { source: 'none' }));
    insertUsageTurn(
      snap(
        't2',
        '2026-10-20T01:01:00Z',
        { opus: [20, 2000, 200, 20, 0.6] },
        { source: 'previous-result', models: { opus: [10, 1000, 100, 10, 0.3] } },
      ),
    );
    expect(totals().c).toBeCloseTo(0.6, 9);
    expect(totals().ti).toBe(2220);
  });

  it('out-of-order arrival: every row carries its own baseline, so order does not matter', () => {
    const s0 = snap('s0', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.3] }, { source: 'none' });
    const s1 = snap(
      's1',
      '2026-10-20T02:00:00Z',
      { opus: [20, 2000, 200, 20, 0.6] },
      { source: 'previous-result', models: { opus: [10, 1000, 100, 10, 0.3] } },
    );
    const s2 = snap(
      's2',
      '2026-10-20T03:00:00Z',
      { opus: [30, 3000, 300, 30, 0.9] },
      { source: 'previous-result', models: { opus: [20, 2000, 200, 20, 0.6] } },
    );
    insertUsageTurn(s0);
    insertUsageTurn(s2);
    expect(insertUsageTurn(s1)).toBe('inserted');
    expect(totals().c).toBeCloseTo(0.9, 9);
    expect(rows().map((r) => r.tokens_in)).toEqual([1110, 1110, 1110]);
    expect(insertUsageTurn(s1)).toBe('duplicate');
  });

  it('new session and fork: a new SDK session id follows the baseline the provider reported', () => {
    insertUsageTurn(
      snap('n1', '2026-10-20T01:00:00Z', { opus: [2, 100, 50, 5, 0.05] }, { source: 'none' }, { session: 'sdk-n' }),
    );
    insertUsageTurn(
      snap(
        'f1',
        '2026-10-20T02:00:00Z',
        { opus: [20, 2000, 200, 20, 0.6] },
        { source: 'cost-state', models: { opus: [10, 1000, 100, 10, 0.3] } },
        { session: 'sdk-fork' },
      ),
    );
    expect(rows().map((r) => r.cost_usd)).toEqual([0.05, expect.closeTo(0.3, 9)]);
  });

  it('compaction keeps the totals running; /clear lowers them and the result counts in full', () => {
    insertUsageTurn(snap('t1', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.3] }, { source: 'none' }));
    insertUsageTurn(
      snap(
        't2',
        '2026-10-20T02:00:00Z',
        { opus: [40, 5000, 400, 300, 0.7] },
        { source: 'previous-result', models: { opus: [10, 1000, 100, 10, 0.3] } },
      ),
    );
    insertUsageTurn(
      snap(
        't3',
        '2026-10-20T03:00:00Z',
        { opus: [2, 100, 50, 5, 0.05] },
        { source: 'previous-result', models: { opus: [40, 5000, 400, 300, 0.7] } },
      ),
    );
    expect(rows().map((r) => r.cost_usd)).toEqual([0.3, expect.closeTo(0.4, 9), 0.05]);
    expect(totals().c).toBeCloseTo(0.75, 9);
  });

  it('a Claude Code that ignored the cost-state reads as a reset, not a negative turn', () => {
    insertUsageTurn(
      snap(
        'd1',
        '2026-10-20T01:00:00Z',
        { opus: [3, 500, 40, 8, 0.02] },
        { source: 'cost-state', models: { opus: [10, 1000, 100, 10, 0.3] } },
      ),
    );
    expect(rows()[0].cost_usd).toBeCloseTo(0.02, 9);
    expect(rows()[0].tokens_in).toBe(543);
  });

  it('a split-less result between split results: its tokens are not counted again', () => {
    insertUsageTurn(snap('s1', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.3] }, { source: 'none' }));
    const rb = insertUsageTurn(
      snap(
        's2',
        '2026-10-20T02:00:00Z',
        null,
        { source: 'previous-result', models: { opus: [10, 1000, 100, 10, 0.3] } },
        { topUsage: [5, 100, 0, 3, 0], cost: 0.35 },
      ),
    );
    insertUsageTurn(
      snap(
        's3',
        '2026-10-20T03:00:00Z',
        { opus: [20, 2000, 200, 20, 0.6] },
        {
          source: 'previous-result',
          models: { opus: [10, 1000, 100, 10, 0.3] },
          costUsd: 0.35,
          tokensSinceSplit: { input: 5, cacheRead: 100, cacheWrite: 0, output: 3 },
        },
      ),
    );
    expect(rb).toBe('inserted');
    expect(totals().c).toBeCloseTo(0.6, 9);
    expect(totals().ti).toBe(2220);
  });

  it('does not write a crash result with zeroed totals or a result equal to its baseline', () => {
    expect(insertUsageTurn(snap('z', '2026-10-20T01:00:00Z', { opus: [0, 0, 0, 0, 0] }, { source: 'none' }))).toBe(
      'zero-delta',
    );
    expect(
      insertUsageTurn(
        snap(
          'same',
          '2026-10-20T02:00:00Z',
          { opus: [10, 1000, 100, 10, 0.3] },
          { source: 'cost-state', models: { opus: [10, 1000, 100, 10, 0.3] } },
        ),
      ),
    ).toBe('zero-delta');
    expect(totals().n).toBe(0);
  });

  it('a snapshot without a reported baseline is taken as its own turn', () => {
    insertUsageTurn(snap('p1', '2026-10-20T01:00:00Z', { opus: [10, 1000, 100, 10, 0.3] }, undefined));
    insertUsageTurn(snap('p2', '2026-10-20T02:00:00Z', { opus: [20, 2000, 200, 20, 0.6] }, undefined));
    expect(rows().map((r) => r.cost_usd)).toEqual([0.3, 0.6]);
  });

  it('a model priced with costBasis unknown leaves the turn cost unknown; tokens still count', () => {
    insertUsageTurn(
      snap(
        'u1',
        '2026-10-20T01:00:00Z',
        { 'gpt-6.1-sol': [100, 0, 0, 20, 0.004] },
        { source: 'none' },
        { basis: { 'gpt-6.1-sol': 'unknown' } },
      ),
    );
    insertUsageTurn(
      snap(
        'u2',
        '2026-10-20T02:00:00Z',
        { 'gpt-6.1-sol': [100, 0, 0, 20, 0.004], opus: [10, 1000, 100, 10, 0.3] },
        { source: 'previous-result', models: { 'gpt-6.1-sol': [100, 0, 0, 20, 0.004] } },
        { basis: { 'gpt-6.1-sol': 'unknown', opus: 'list' } },
      ),
    );
    const r = rows();
    expect(r[0].cost_usd).toBeNull();
    expect(r[0].tokens_in).toBe(100);
    expect(r[1].cost_usd).toBeCloseTo(0.3, 9);
    const child = getDb().prepare("SELECT cost_usd FROM usage_turn_models WHERE usage_uuid = 'u1'").get() as {
      cost_usd: number | null;
    };
    expect(child.cost_usd).toBeNull();
    const parent = getDb().prepare("SELECT cost_estimated FROM usage_turns WHERE usage_uuid = 'u1'").get() as {
      cost_estimated: number;
    };
    expect(parent.cost_estimated).toBe(0);
  });

  it('cost-only change (tokens same) still recorded; an unknown earlier model cost stays unknown', () => {
    const d = diffUsageSnapshots(
      {
        models: { a: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, costUsd: null } },
        total: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, costUsd: 0.1 },
      },
      {
        models: { a: { input: 2, cacheRead: 0, cacheWrite: 0, output: 2, costUsd: 0.2 } },
        total: { input: 2, cacheRead: 0, cacheWrite: 0, output: 2, costUsd: 0.2 },
      },
    );
    expect(d.models.a.costUsd).toBeNull();
    expect(d.total.costUsd).toBeCloseTo(0.1, 9);
  });
});
