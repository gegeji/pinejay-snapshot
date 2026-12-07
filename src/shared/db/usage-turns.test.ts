import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { closeDb, getDb } from './index.js';
import {
  getActiveSessionCountSince,
  insertUsageTurn,
  usageRowFromAgentTrace,
  backfillUsageTurnsFromAgentTraces,
  type UsageTurnRow,
  type AgentTraceUsageSource,
} from './usage-turns.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

function baseRow(overrides: Partial<UsageTurnRow> = {}): UsageTurnRow {
  return {
    usage_uuid: 'u-1',
    created_at: '2026-07-02T00:00:00.000Z',
    agent_group_id: 'feed_intel',
    session_id: 'sess-1',
    turn_id: null,
    kind: 'chat',
    channel: 'telegram',
    provider: 'claude',
    model_id: 'claude-opus-4',
    tokens_in: 100,
    tokens_out: 50,
    cache_read_tokens: 25,
    cache_write_tokens: 5,
    cost_usd: 0.25,
    cost_estimated: 0,
    usage_json: '{"provider":"claude"}',
    ...overrides,
  };
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

describe('insertUsageTurn', () => {
  it('inserts a row and reads it back', () => {
    insertUsageTurn(baseRow());
    const row = getDb().prepare('SELECT * FROM usage_turns WHERE usage_uuid = ?').get('u-1') as UsageTurnRow;
    expect(row.agent_group_id).toBe('feed_intel');
    expect(row.tokens_in).toBe(100);
    expect(row.cache_read_tokens).toBe(25);
    expect(row.cache_write_tokens).toBe(5);
    expect(row.cost_estimated).toBe(0);
  });

  it('is idempotent on usage_uuid — a re-insert is a silent no-op, first write wins', () => {
    insertUsageTurn(baseRow({ tokens_in: 100 }));
    insertUsageTurn(baseRow({ tokens_in: 999 }));
    const rows = getDb().prepare('SELECT tokens_in FROM usage_turns WHERE usage_uuid = ?').all('u-1') as Array<{
      tokens_in: number;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].tokens_in).toBe(100);
  });

  it('stores NULLable columns as NULL', () => {
    insertUsageTurn(
      baseRow({
        turn_id: null,
        channel: null,
        provider: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
        cost_usd: null,
        usage_json: null,
      }),
    );
    const row = getDb().prepare('SELECT * FROM usage_turns WHERE usage_uuid = ?').get('u-1') as UsageTurnRow;
    expect(row.turn_id).toBeNull();
    expect(row.channel).toBeNull();
    expect(row.cache_read_tokens).toBeNull();
    expect(row.cache_write_tokens).toBeNull();
    expect(row.cost_usd).toBeNull();
    expect(row.usage_json).toBeNull();
  });
});

describe('usageRowFromAgentTrace', () => {
  function trace(overrides: Partial<AgentTraceUsageSource> = {}): AgentTraceUsageSource {
    return {
      turn_id: 't-1',
      session_id: 'chron-sess',
      actor: '对话官',
      created_at: '2026-06-30T01:00:00.000Z',
      completed_at: '2026-06-30T01:00:05.000Z',
      model_id: 'claude-opus-4',
      tokens_in: 10,
      tokens_out: 5,
      cost_usd: 0.01,
      usage_json: '{"provider":"claude","costEstimated":false}',
      ...overrides,
    };
  }

  it('uses a stable backfill:<turn_id> key so re-runs stay idempotent', () => {
    expect(usageRowFromAgentTrace(trace()).usage_uuid).toBe('backfill:t-1');
  });

  it('pins agent_group_id to chronicle_agent and copies session_id/turn_id', () => {
    const row = usageRowFromAgentTrace(trace());
    expect(row.agent_group_id).toBe('chronicle_agent');
    expect(row.session_id).toBe('chron-sess');
    expect(row.turn_id).toBe('t-1');
  });

  it('reverse-derives kind from actor: 对话官→chat, 编纂官*→task, system→null', () => {
    expect(usageRowFromAgentTrace(trace({ actor: '对话官' })).kind).toBe('chat');
    expect(usageRowFromAgentTrace(trace({ actor: '编纂官' })).kind).toBe('task');
    expect(usageRowFromAgentTrace(trace({ actor: '编纂官-cron-2h' })).kind).toBe('task');
    expect(usageRowFromAgentTrace(trace({ actor: 'system' })).kind).toBeNull();
  });

  it('uses completed_at as created_at, falling back to created_at when unclosed', () => {
    expect(usageRowFromAgentTrace(trace()).created_at).toBe('2026-06-30T01:00:05.000Z');
    expect(usageRowFromAgentTrace(trace({ completed_at: null })).created_at).toBe('2026-06-30T01:00:00.000Z');
  });

  it('honours usage_json.costEstimated when present', () => {
    expect(usageRowFromAgentTrace(trace({ usage_json: '{"costEstimated":true}' })).cost_estimated).toBe(1);
    expect(usageRowFromAgentTrace(trace({ usage_json: '{"costEstimated":false}' })).cost_estimated).toBe(0);
  });

  it('falls back to the model_id heuristic when usage_json lacks the flag', () => {
    expect(usageRowFromAgentTrace(trace({ model_id: 'gpt-5', usage_json: null })).cost_estimated).toBe(1);
    expect(usageRowFromAgentTrace(trace({ model_id: null, usage_json: null })).cost_estimated).toBe(1);
    expect(usageRowFromAgentTrace(trace({ model_id: 'claude-opus-4', usage_json: null })).cost_estimated).toBe(0);
  });

  it('parses provider out of usage_json', () => {
    expect(usageRowFromAgentTrace(trace({ usage_json: '{"provider":"codex"}' })).provider).toBe('codex');
    expect(usageRowFromAgentTrace(trace({ usage_json: 'not json' })).provider).toBeNull();
  });

  it('promotes cache counters from a valid historical breakdown', () => {
    const row = usageRowFromAgentTrace(
      trace({
        usage_json:
          '{"provider":"claude","breakdown":[{"key":"cache_read_input_tokens","value":30},{"key":"cache_creation_input_tokens","value":7}]}',
      }),
    );
    expect(row.cache_read_tokens).toBe(30);
    expect(row.cache_write_tokens).toBe(7);
  });
});

describe('getActiveSessionCountSince', () => {
  it('counts distinct sessions with a turn at/after the cutoff, ignoring older turns', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'u-old', session_id: 'sess-old', created_at: '2026-07-01T00:00:00.000Z' }));
    insertUsageTurn(baseRow({ usage_uuid: 'u-1', session_id: 'sess-1', created_at: '2026-07-02T00:00:00.000Z' }));
    insertUsageTurn(baseRow({ usage_uuid: 'u-2', session_id: 'sess-2', created_at: '2026-07-02T01:00:00.000Z' }));
    insertUsageTurn(baseRow({ usage_uuid: 'u-3', session_id: 'sess-1', created_at: '2026-07-02T02:00:00.000Z' }));

    expect(getActiveSessionCountSince('2026-07-02T00:00:00.000Z')).toBe(2);
  });

  it('returns 0 when no turn falls at/after the cutoff', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'u-1', created_at: '2026-07-02T00:00:00.000Z' }));
    expect(getActiveSessionCountSince('2026-08-01T00:00:00.000Z')).toBe(0);
  });
});

describe('backfillUsageTurnsFromAgentTraces', () => {
  const traces: AgentTraceUsageSource[] = [
    {
      turn_id: 't-1',
      session_id: 's',
      actor: '对话官',
      created_at: '2026-06-30T01:00:00.000Z',
      completed_at: '2026-06-30T01:00:05.000Z',
      model_id: 'claude-opus-4',
      tokens_in: 10,
      tokens_out: 5,
      cost_usd: 0.01,
      usage_json: '{"provider":"claude"}',
    },
    {
      turn_id: 't-2',
      session_id: 's',
      actor: '编纂官',
      created_at: '2026-06-30T02:00:00.000Z',
      completed_at: null,
      model_id: 'claude-opus-4',
      tokens_in: 20,
      tokens_out: 8,
      cost_usd: 0.02,
      usage_json: null,
    },
  ];

  it('inserts one ledger row per trace and reports counts', () => {
    const result = backfillUsageTurnsFromAgentTraces(traces);
    expect(result).toEqual({ scanned: 2, inserted: 2 });
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
    expect(count).toBe(2);
  });

  it('is idempotent — a second run inserts nothing', () => {
    backfillUsageTurnsFromAgentTraces(traces);
    const second = backfillUsageTurnsFromAgentTraces(traces);
    expect(second).toEqual({ scanned: 2, inserted: 0 });
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n;
    expect(count).toBe(2);
  });
});

describe('insertUsageTurn per-model split', () => {
  const splitJson = JSON.stringify({
    provider: 'claude',
    rawUsage: {
      modelUsage: {
        'claude-sonnet-4-6': {
          inputTokens: 28,
          cacheReadInputTokens: 900,
          cacheCreationInputTokens: 72,
          outputTokens: 40,
          costUSD: 2.7,
        },
        'claude-haiku-4-5': {
          inputTokens: 10,
          cacheReadInputTokens: 90,
          cacheCreationInputTokens: 0,
          outputTokens: 5,
          costUSD: 0.3,
        },
      },
    },
  });

  function children(usageUuid: string) {
    return getDb()
      .prepare(`SELECT * FROM usage_turn_models WHERE usage_uuid = ? ORDER BY model_id`)
      .all(usageUuid) as Array<{
      model_id: string;
      tokens_in: number | null;
      tokens_out: number | null;
      cache_read_tokens: number | null;
      cost_usd: number | null;
    }>;
  }

  it('writes one child row per reported model with billed-input semantics', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'u-split', usage_json: splitJson, cost_usd: 3 }));

    const rows = children('u-split');
    expect(rows.map((r) => r.model_id)).toEqual(['claude-haiku-4-5', 'claude-sonnet-4-6']);
    expect(rows[1].tokens_in).toBe(28 + 900 + 72);
    expect(rows[1].tokens_out).toBe(40);
    expect(rows[1].cache_read_tokens).toBe(900);
  });

  it('splits cost so the children sum to the parent turn cost', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'u-cost', usage_json: splitJson, cost_usd: 3 }));

    const total = children('u-cost').reduce((sum, r) => sum + (r.cost_usd ?? 0), 0);
    expect(total).toBeCloseTo(3);
  });

  it('writes no children when the provider reported no split', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'u-nosplit', usage_json: '{"provider":"codex"}' }));

    expect(children('u-nosplit')).toEqual([]);
  });

  it('is idempotent on re-delivery of the same turn', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'u-retry', usage_json: splitJson, cost_usd: 3 }));
    insertUsageTurn(baseRow({ usage_uuid: 'u-retry', usage_json: splitJson, cost_usd: 3 }));

    expect(children('u-retry')).toHaveLength(2);
  });

  it('ignores a model entry that carries no usable counter', () => {
    const json = JSON.stringify({
      provider: 'claude',
      rawUsage: { modelUsage: { 'model-empty': { costUSD: 0 }, 'model-real': { inputTokens: 5 } } },
    });
    insertUsageTurn(baseRow({ usage_uuid: 'u-empty', usage_json: json }));

    expect(children('u-empty').map((r) => r.model_id)).toEqual(['model-real']);
  });
});

describe('insertUsageTurn cumulative Claude snapshots', () => {
  type Model = [input: number, cacheRead: number, cacheWrite: number, output: number, cost: number];
  const OPUS = 'claude-opus-4-8';

  const modelUsageOf = (models: Record<string, Model>) =>
    Object.fromEntries(
      Object.entries(models).map(([id, m]) => [
        id,
        {
          inputTokens: m[0],
          cacheReadInputTokens: m[1],
          cacheCreationInputTokens: m[2],
          outputTokens: m[3],
          costUSD: m[4],
        },
      ]),
    );

  function snapshotRow(
    uuid: string,
    at: string,
    models: Record<string, Model>,
    baseline: 'none' | Record<string, Model>,
    overrides: Partial<UsageTurnRow> = {},
  ): UsageTurnRow {
    const totals = Object.values(models).reduce(
      (a, m) => [a[0] + m[0], a[1] + m[1], a[2] + m[2], a[3] + m[3], a[4] + m[4]] as Model,
      [0, 0, 0, 0, 0] as Model,
    );
    const modelUsage = modelUsageOf(models);
    const cumulativeBaseline =
      baseline === 'none'
        ? { source: 'none', costUsd: null, models: {}, tokensSinceSplit: null }
        : {
            source: 'previous-result',
            costUsd: Object.values(baseline).reduce((sum, m) => sum + m[4], 0),
            models: modelUsageOf(baseline),
            tokensSinceSplit: null,
          };
    return baseRow({
      usage_uuid: uuid,
      created_at: at,
      model_id: 'claude-opus-4-8',
      tokens_in: totals[0] + totals[1] + totals[2],
      tokens_out: totals[3],
      cache_read_tokens: totals[1],
      cache_write_tokens: totals[2],
      cost_usd: totals[4],
      provider_session_id: 'sdk-1',
      cumulative: 1,
      usage_json: JSON.stringify({
        provider: 'claude',
        tokensIn: totals[0] + totals[1] + totals[2],
        tokensOut: totals[3],
        costUsd: totals[4],
        costEstimated: false,
        breakdown: [
          { key: 'input_tokens', label: 'Input (uncached)', value: totals[0] },
          { key: 'cache_read_input_tokens', label: 'Cache read', value: totals[1] },
          { key: 'cache_creation_input_tokens', label: 'Cache write', value: totals[2] },
          { key: 'output_tokens', label: 'Output', value: totals[3] },
        ],
        rawUsage: { modelUsage },
        modelId: 'claude-opus-4-8',
        cumulative: true,
        providerSessionId: 'sdk-1',
        cumulativeBaseline,
      }),
      ...overrides,
    });
  }

  interface Stored {
    usage_uuid: string;
    tokens_in: number;
    tokens_out: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cost_usd: number;
    cumulative_cost_usd: number | null;
    provider_session_id: string | null;
    model_id: string;
    usage_json: string;
  }

  function stored(): Stored[] {
    return getDb()
      .prepare(
        `SELECT usage_uuid, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd,
                cumulative_cost_usd, provider_session_id, model_id, usage_json
           FROM usage_turns ORDER BY created_at, id`,
      )
      .all() as Stored[];
  }

  function children(uuid: string) {
    return getDb()
      .prepare(
        'SELECT model_id, tokens_in, tokens_out, cost_usd FROM usage_turn_models WHERE usage_uuid = ? ORDER BY model_id',
      )
      .all(uuid) as Array<{ model_id: string; tokens_in: number; tokens_out: number; cost_usd: number }>;
  }

  const T1: Model = [10, 1000, 200, 50, 0.5];
  const T2: Model = [15, 2500, 300, 90, 0.8];
  const T3: Model = [18, 4500, 300, 100, 1.1];

  it('stores three turns of one session as three per-turn deltas', () => {
    expect(insertUsageTurn(snapshotRow('t1', '2026-10-20T01:00:00.000Z', { [OPUS]: T1 }, 'none'))).toBe('inserted');
    insertUsageTurn(snapshotRow('t2', '2026-10-20T02:00:00.000Z', { [OPUS]: T2 }, { [OPUS]: T1 }));
    insertUsageTurn(snapshotRow('t3', '2026-10-20T03:00:00.000Z', { [OPUS]: T3 }, { [OPUS]: T2 }));

    const rows = stored();
    expect(rows.map((r) => r.tokens_in)).toEqual([1210, 5 + 1500 + 100, 3 + 2000]);
    expect(rows.map((r) => r.tokens_out)).toEqual([50, 40, 10]);
    expect(rows[1].cost_usd).toBeCloseTo(0.3, 9);
    expect(rows[2].cost_usd).toBeCloseTo(0.3, 9);
    expect(rows.map((r) => r.cumulative_cost_usd)).toEqual([0.5, 0.8, 1.1]);
    expect(rows.every((r) => r.provider_session_id === 'sdk-1')).toBe(true);
    const total = getDb().prepare('SELECT SUM(cost_usd) AS c FROM usage_turns').get() as { c: number };
    expect(total.c).toBeCloseTo(1.1, 9);
    const envelope = JSON.parse(rows[1].usage_json);
    expect(envelope.tokensIn).toBe(1605);
    expect(envelope.breakdown.find((b: { key: string }) => b.key === 'cache_read_input_tokens').value).toBe(1500);
    expect(envelope.cumulativeSnapshot.costUsd).toBe(0.8);
    expect(envelope.cumulativeBaseline.source).toBe('previous-result');
    expect(envelope.rawUsage.modelUsage[OPUS].cacheReadInputTokens).toBe(2500);
    expect(children('t2')).toEqual([
      { model_id: OPUS, tokens_in: 1605, tokens_out: 40, cost_usd: expect.closeTo(0.3, 9) },
    ]);
  });

  it('takes the snapshot as-is when /clear lowers the totals below the baseline', () => {
    const big: Model = [100, 50_000, 4000, 900, 3];
    const small: Model = [5, 800, 900, 30, 0.07];
    insertUsageTurn(snapshotRow('t1', '2026-10-20T01:00:00.000Z', { [OPUS]: big }, 'none'));
    insertUsageTurn(snapshotRow('t2', '2026-10-20T02:00:00.000Z', { [OPUS]: small }, { [OPUS]: big }));
    insertUsageTurn(
      snapshotRow('t3', '2026-10-20T03:00:00.000Z', { [OPUS]: [6, 1800, 900, 40, 0.1] }, { [OPUS]: small }),
    );
    const rows = stored();
    expect(rows[1].tokens_in).toBe(1705);
    expect(rows[1].cost_usd).toBeCloseTo(0.07, 9);
    expect(JSON.parse(rows[1].usage_json).deltaReset).toBe(true);
    expect(rows[2].tokens_in).toBe(1001);
    expect(rows[2].cost_usd).toBeCloseTo(0.03, 9);
  });

  it('does not write a result equal to its baseline or a crash result with zeroed totals', () => {
    insertUsageTurn(snapshotRow('t1', '2026-10-20T01:00:00.000Z', { [OPUS]: T1 }, 'none'));
    expect(insertUsageTurn(snapshotRow('t2', '2026-10-20T02:00:00.000Z', { [OPUS]: T1 }, { [OPUS]: T1 }))).toBe(
      'zero-delta',
    );
    expect(
      insertUsageTurn(snapshotRow('t3', '2026-10-20T03:00:00.000Z', { [OPUS]: [0, 0, 0, 0, 0] }, { [OPUS]: T1 })),
    ).toBe('zero-delta');
    insertUsageTurn(
      snapshotRow('t4', '2026-10-20T04:00:00.000Z', { [OPUS]: [12, 1500, 200, 60, 0.6] }, { [OPUS]: T1 }),
    );
    const rows = stored();
    expect(rows.map((r) => r.usage_uuid)).toEqual(['t1', 't4']);
    expect(rows[1].tokens_in).toBe(502);
    expect(rows.every((r) => r.tokens_in >= 0 && r.cost_usd >= 0)).toBe(true);
  });

  it('is idempotent on re-delivery of the same usage_uuid', () => {
    const row = snapshotRow('t1', '2026-10-20T01:00:00.000Z', { [OPUS]: T1 }, 'none');
    insertUsageTurn(row);
    expect(insertUsageTurn(row)).toBe('duplicate');
    expect(stored()).toHaveLength(1);
  });

  it('differences opus and a haiku side call separately', () => {
    const first: Record<string, Model> = {
      [OPUS]: [10, 1000, 100, 40, 0.5],
      'claude-haiku-4-5': [200, 0, 0, 20, 0.001],
    };
    insertUsageTurn(snapshotRow('t1', '2026-10-20T01:00:00.000Z', first, 'none'));
    insertUsageTurn(
      snapshotRow(
        't2',
        '2026-10-20T02:00:00.000Z',
        { [OPUS]: [12, 3000, 100, 80, 0.9], 'claude-haiku-4-5': [500, 0, 0, 30, 0.003] },
        first,
      ),
    );
    expect(children('t2')).toEqual([
      { model_id: 'claude-haiku-4-5', tokens_in: 300, tokens_out: 10, cost_usd: expect.closeTo(0.002, 9) },
      { model_id: OPUS, tokens_in: 2002, tokens_out: 40, cost_usd: expect.closeTo(0.4, 9) },
    ]);
    const parent = stored()[1];
    expect(parent.tokens_in).toBe(2302);
    expect(parent.cost_usd).toBeCloseTo(0.402, 9);
    expect(parent.model_id).toBe(OPUS);
  });

  it('never takes a baseline from earlier ledger rows', () => {
    const legacy = snapshotRow('old', '2026-10-19T23:00:00.000Z', { [OPUS]: [10, 1000, 100, 40, 0.5] }, 'none');
    insertUsageTurn({ ...legacy, cumulative: 0, provider_session_id: null });
    insertUsageTurn(snapshotRow('t1', '2026-10-20T01:00:00.000Z', { [OPUS]: [12, 1600, 100, 50, 0.6] }, 'none'));
    insertUsageTurn(snapshotRow('t2', '2026-10-20T02:00:00.000Z', { [OPUS]: [20, 5000, 100, 90, 0.9] }, 'none'));
    expect(stored().map((r) => r.tokens_in)).toEqual([1110, 1712, 5120]);
  });

  it('leaves non-cumulative rows (codex, legacy) as reported', () => {
    insertUsageTurn(baseRow({ usage_uuid: 'c1', provider: 'codex', cost_usd: 0.01, cost_estimated: 1 }));
    insertUsageTurn(baseRow({ usage_uuid: 'c2', provider: 'codex', cost_usd: 0.01, cost_estimated: 1 }));
    expect(stored().map((r) => r.cost_usd)).toEqual([0.01, 0.01]);
  });
});
