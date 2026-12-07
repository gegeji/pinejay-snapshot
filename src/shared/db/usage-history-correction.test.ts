import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './index.js';
import type { UsageSnapshot } from '../contracts/shared/usage-cumulative.js';
import {
  correctUsageHistory,
  parentChildMismatches,
  rollbackUsageCorrection,
  USAGE_CORRECTION_VERSION,
} from './usage-history-correction.js';
import type { HistoryBaseline, HistoryEvidence } from './usage-history-evidence.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

type Model = [input: number, cacheRead: number, cacheWrite: number, output: number, cost: number];

let seq = 0;

function insertParent(row: {
  session?: string;
  at: string;
  provider?: string;
  model?: string;
  tokensIn: number | null;
  tokensOut: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  cost: number | null;
  costEstimated?: number;
  providerSession?: string | null;
  group?: string;
}): string {
  seq += 1;
  const uuid = `h-${String(seq).padStart(3, '0')}`;
  getDb()
    .prepare(
      `INSERT INTO usage_turns
         (usage_uuid, created_at, agent_group_id, session_id, provider, model_id, tokens_in, tokens_out,
          cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated, usage_json, provider_session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      uuid,
      row.at,
      row.group ?? 'demo_group',
      row.session ?? 'sess-a',
      row.provider ?? 'claude',
      row.model ?? 'claude-opus-4-8',
      row.tokensIn,
      row.tokensOut,
      row.cacheRead ?? null,
      row.cacheWrite ?? null,
      row.cost,
      row.costEstimated ?? 0,
      row.providerSession ?? null,
    );
  return uuid;
}

function insertSplit(at: string, models: Record<string, Model>, session = 'sess-a'): string {
  const sum = Object.values(models).reduce(
    (a, m) => [a[0] + m[0], a[1] + m[1], a[2] + m[2], a[3] + m[3], a[4] + m[4]] as Model,
    [0, 0, 0, 0, 0] as Model,
  );
  const uuid = insertParent({
    session,
    at,
    tokensIn: sum[0] + sum[1] + sum[2],
    tokensOut: sum[3],
    cacheRead: sum[1],
    cacheWrite: sum[2],
    cost: sum[4],
  });
  for (const [model, m] of Object.entries(models)) {
    getDb()
      .prepare(
        `INSERT INTO usage_turn_models
           (usage_uuid, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuid, model, m[0] + m[1] + m[2], m[3], m[1], m[2], m[4]);
  }
  return uuid;
}

interface Parent {
  usage_uuid: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cache_read_tokens: number | null;
  cost_usd: number | null;
  cost_estimated: number;
}

function parent(uuid: string): Parent {
  return getDb()
    .prepare(
      'SELECT usage_uuid, tokens_in, tokens_out, cache_read_tokens, cost_usd, cost_estimated FROM usage_turns WHERE usage_uuid = ?',
    )
    .get(uuid) as Parent;
}

function children(uuid: string) {
  return getDb()
    .prepare(
      'SELECT model_id, tokens_in, tokens_out, cost_usd FROM usage_turn_models WHERE usage_uuid = ? ORDER BY model_id',
    )
    .all(uuid) as Array<{ model_id: string; tokens_in: number; tokens_out: number; cost_usd: number }>;
}

function snapshot(): string {
  return JSON.stringify([
    getDb().prepare('SELECT * FROM usage_turns ORDER BY usage_uuid').all(),
    getDb().prepare('SELECT * FROM usage_turn_models ORDER BY usage_uuid, model_id').all(),
  ]);
}

let records: Record<string, HistoryBaseline> = {};

const OPUS = 'claude-opus-4-8';

function costState(models: Record<string, Model>, position: number, transcript = 'rec-1.jsonl'): HistoryBaseline {
  const snapshot: UsageSnapshot = {
    models: {},
    total: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 },
  };
  for (const [id, m] of Object.entries(models)) {
    snapshot.models[id] = { input: m[0], cacheRead: m[1], cacheWrite: m[2], output: m[3], costUsd: m[4] };
    snapshot.total.input += m[0];
    snapshot.total.cacheRead += m[1];
    snapshot.total.cacheWrite += m[2];
    snapshot.total.output += m[3];
    snapshot.total.costUsd = (snapshot.total.costUsd ?? 0) + m[4];
  }
  return { kind: 'cost-state', snapshot, transcript, baselinePosition: position };
}

function fromZero(transcript = 'rec-1.jsonl'): HistoryBaseline {
  return { kind: 'none', snapshot: null, transcript, baselinePosition: -1 };
}

const evidence: HistoryEvidence = (row) => records[row.createdAt] ?? { kind: 'unknown', reason: 'no-record' };

function correct(withEvidence = true) {
  return getDb().transaction(() =>
    correctUsageHistory(getDb(), { now: '2026-10-20T00:00:00.000Z', evidence: withEvidence ? evidence : null }),
  )();
}

beforeEach(() => {
  initMigratedTestDb();
  seq = 0;
  records = {};
});

afterEach(() => {
  closeDb();
});

describe('correctUsageHistory', () => {
  const T1 = '2026-10-01T01:00:00.000Z';
  const T2 = '2026-10-01T02:00:00.000Z';
  const T3 = '2026-10-01T03:00:00.000Z';

  it('subtracts the cost-state each resumed turn continued from', () => {
    const a = insertSplit(T1, { [OPUS]: [10, 1000, 200, 50, 0.5] });
    const b = insertSplit(T2, { [OPUS]: [15, 2500, 300, 90, 0.8] });
    const c = insertSplit(T3, { [OPUS]: [18, 4500, 300, 100, 1.1] });
    records = {
      [T1]: fromZero(),
      [T2]: costState({ [OPUS]: [10, 1000, 200, 50, 0.5] }, 10),
      [T3]: costState({ [OPUS]: [15, 2500, 300, 90, 0.8] }, 20),
    };

    const result = correct();

    expect(result).toMatchObject({ corrected: 2, ownTurns: 1, noEvidence: 0 });
    expect(parent(a).tokens_in).toBe(1210);
    expect(parent(b).tokens_in).toBe(1605);
    expect(parent(b).cost_usd).toBeCloseTo(0.3, 9);
    expect(parent(c).tokens_in).toBe(2003);
    expect(parent(c).tokens_out).toBe(10);
    const total = getDb().prepare('SELECT SUM(cost_usd) AS c FROM usage_turns').get() as { c: number };
    expect(total.c).toBeCloseTo(1.1, 9);
    expect(children(b)).toEqual([
      { model_id: OPUS, tokens_in: 1605, tokens_out: 40, cost_usd: expect.closeTo(0.3, 9) },
    ]);
  });

  it('keeps rows whose totals started at zero even when they exceed the previous row (no cost-state)', () => {
    const a = insertSplit(T1, { [OPUS]: [3, 18_000, 12_000, 4, 0.09] });
    const b = insertSplit(T2, { [OPUS]: [10, 18_100, 12_751, 6, 0.017367] });
    records = { [T1]: fromZero('rec-1.jsonl'), [T2]: fromZero('rec-2.jsonl') };
    const result = correct();
    expect(result).toMatchObject({ corrected: 0, ownTurns: 2 });
    expect(parent(a).tokens_in).toBe(30_003);
    expect(parent(b).tokens_in).toBe(30_861);
    expect(parent(b).cost_usd).toBeCloseTo(0.017367, 9);
  });

  it('keeps a row below its cost-state (Claude Code did not continue from it)', () => {
    const reset = insertSplit(T2, { [OPUS]: [5, 800, 900, 30, 0.07] });
    records = { [T2]: costState({ [OPUS]: [100, 50_000, 4000, 900, 3] }, 10) };
    const result = correct();
    expect(result.resets).toBe(1);
    expect(parent(reset).tokens_in).toBe(1705);
    expect(parent(reset).cost_usd).toBeCloseTo(0.07, 9);
  });

  it('zeroes a row equal to its cost-state but keeps the row', () => {
    const dup = insertSplit(T2, { [OPUS]: [10, 1000, 200, 50, 0.5] });
    records = { [T2]: costState({ [OPUS]: [10, 1000, 200, 50, 0.5] }, 10) };
    const result = correct();
    expect(result.duplicates).toBe(1);
    expect(parent(dup)).toMatchObject({ tokens_in: 0, tokens_out: 0, cost_usd: 0 });
    expect(children(dup)).toEqual([{ model_id: OPUS, tokens_in: 0, tokens_out: 0, cost_usd: 0 }]);
    const action = getDb().prepare('SELECT action FROM usage_turn_corrections WHERE usage_uuid = ?').get(dup) as {
      action: string;
    };
    expect(action.action).toBe('duplicate');
  });

  it('a killed process leaves the older cost-state; the next row continues from it, a second row in the segment is ambiguous', () => {
    insertSplit(T1, { [OPUS]: [10, 1000, 100, 10, 0.5] });
    const b = insertSplit(T2, { [OPUS]: [15, 1500, 150, 15, 0.8] });
    const c = insertSplit(T3, { [OPUS]: [13, 1300, 130, 13, 0.7] });
    const c1 = costState({ [OPUS]: [10, 1000, 100, 10, 0.5] }, 10);
    records = { [T1]: fromZero(), [T2]: c1, [T3]: c1 };
    const result = correct();
    expect(result).toMatchObject({ corrected: 1, ambiguous: 1 });
    expect(parent(b).cost_usd).toBeCloseTo(0.3, 9);
    expect(parent(c).cost_usd).toBeCloseTo(0.7, 9);
  });

  it('counts a second row before any cost-state of the same record as ambiguous, not as its own turn', () => {
    insertSplit(T1, { [OPUS]: [10, 1000, 100, 10, 0.5] });
    const b = insertSplit(T2, { [OPUS]: [15, 1500, 150, 15, 0.8] });
    records = { [T1]: fromZero(), [T2]: fromZero() };
    const result = correct();
    expect(result).toMatchObject({ ownTurns: 1, ambiguous: 1, corrected: 0 });
    expect(parent(b).cost_usd).toBeCloseTo(0.8, 9);
  });

  it('counts rows whose records could not be read separately and keeps them', () => {
    const a = insertSplit(T2, { [OPUS]: [20, 2000, 100, 80, 0.9] });
    records = { [T2]: { kind: 'unknown', reason: 'unreadable' } };
    expect(correct()).toMatchObject({ corrected: 0, unreadable: 1, noEvidence: 0 });
    expect(parent(a).tokens_in).toBe(2120);
  });

  it('leaves all-zero errored rows alone', () => {
    const zero = insertParent({ at: T2, tokensIn: 0, tokensOut: 0, cost: 0 });
    records = { [T2]: costState({ [OPUS]: [10, 1000, 200, 50, 0.5] }, 10) };
    const result = correct();
    expect(parent(zero)).toMatchObject({ tokens_in: 0, cost_usd: 0 });
    expect(result.scanned).toBe(0);
  });

  it('differences each model separately', () => {
    const second = insertSplit(T2, {
      [OPUS]: [12, 3000, 100, 80, 0.9],
      'claude-haiku-4-5': [200, 0, 0, 20, 0.001],
    });
    records = {
      [T2]: costState({ [OPUS]: [10, 1000, 100, 40, 0.5], 'claude-haiku-4-5': [200, 0, 0, 20, 0.001] }, 10),
    };
    correct();
    expect(children(second)).toEqual([
      { model_id: 'claude-haiku-4-5', tokens_in: 0, tokens_out: 0, cost_usd: 0 },
      { model_id: OPUS, tokens_in: 2002, tokens_out: 40, cost_usd: expect.closeTo(0.4, 9) },
    ]);
    expect(parent(second).tokens_in).toBe(2002);
    expect(parentChildMismatches(getDb())).toEqual([]);
  });

  it('without child rows keeps the per-turn tokens and differences only the cost', () => {
    const b = insertParent({ at: T2, tokensIn: 708, tokensOut: 25, cacheRead: 700, cacheWrite: 0, cost: 0.35 });
    records = { [T2]: costState({ [OPUS]: [10, 500, 20, 30, 0.2] }, 10) };
    correct();
    expect(parent(b).tokens_in).toBe(708);
    expect(parent(b).cost_usd).toBeCloseTo(0.15, 9);
    expect(children(b)).toEqual([]);
  });

  it('keeps rows without session-record evidence, and every Claude row when no records are given', () => {
    const a = insertSplit(T2, { [OPUS]: [20, 2000, 100, 80, 0.9] });
    expect(correct()).toMatchObject({ corrected: 0, noEvidence: 1 });
    records = { [T2]: costState({ [OPUS]: [10, 1000, 100, 40, 0.5] }, 10) };
    expect(correct(false)).toMatchObject({ corrected: 0, noEvidence: 1 });
    expect(parent(a).tokens_in).toBe(2120);
  });

  it('keeps panel sessions apart and leaves rows without a session id alone', () => {
    insertSplit(T1, { [OPUS]: [10, 1000, 100, 40, 0.5] }, 'sess-a');
    const other = insertSplit(T2, { [OPUS]: [20, 2000, 100, 80, 0.9] }, 'sess-b');
    const orphan = insertParent({ session: '', at: T3, tokensIn: 999, tokensOut: 9, cost: 9 });
    const c1 = costState({ [OPUS]: [10, 1000, 100, 40, 0.5] }, 10);
    records = { [T1]: c1, [T2]: c1, [T3]: c1 };
    const result = correct();
    expect(result.ambiguous).toBe(0);
    expect(parent(other).tokens_in).toBe(1010);
    expect(parent(orphan)).toMatchObject({ tokens_in: 999, cost_usd: 9 });
    expect(result.ungroupable).toBe(1);
  });

  it('leaves rows written by the delta path untouched', () => {
    const live = insertParent({ at: T2, tokensIn: 300, tokensOut: 10, cost: 0.05, providerSession: 'sdk-1' });
    records = { [T2]: costState({ [OPUS]: [1, 100, 10, 5, 0.01] }, 10) };
    correct();
    expect(parent(live)).toMatchObject({ tokens_in: 300, cost_usd: 0.05 });
  });

  it('prices previously unpriced gpt-6.1-sol Codex rows as an estimate and leaves unknown models NULL', () => {
    const sol = insertParent({
      provider: 'codex',
      model: 'gpt-6.1-sol',
      at: '2026-10-10T01:00:00.000Z',
      tokensIn: 100_000,
      cacheRead: 50_000,
      tokensOut: 10_000,
      cost: null,
      costEstimated: 1,
    });
    const unknown = insertParent({
      provider: 'codex',
      model: 'gpt-7-unlisted',
      at: '2026-10-10T02:00:00.000Z',
      tokensIn: 1000,
      tokensOut: 10,
      cost: null,
      costEstimated: 1,
    });
    const result = correct();
    expect(result.priced).toBe(1);
    expect(parent(sol).cost_usd).toBeCloseTo(0.1 + 0.005 + 0.1, 9);
    expect(parent(sol).cost_estimated).toBe(1);
    expect(parent(sol).tokens_in).toBe(100_000);
    expect(parent(unknown).cost_usd).toBeNull();
  });

  function seedForRerun() {
    insertSplit(T1, { [OPUS]: [10, 1000, 200, 50, 0.5] });
    insertSplit(T2, { [OPUS]: [15, 2500, 300, 90, 0.8] });
    insertSplit(T3, { [OPUS]: [15, 2500, 300, 90, 0.8] });
    insertParent({
      provider: 'codex',
      model: 'gpt-6.1-sol',
      at: '2026-10-10T01:00:00.000Z',
      tokensIn: 10,
      tokensOut: 1,
      cost: null,
      costEstimated: 1,
    });
    records = {
      [T1]: fromZero(),
      [T2]: costState({ [OPUS]: [10, 1000, 200, 50, 0.5] }, 10),
      [T3]: costState({ [OPUS]: [15, 2500, 300, 90, 0.8] }, 20),
    };
  }

  it('is idempotent: a second run changes nothing', () => {
    seedForRerun();
    correct();
    const once = snapshot();
    const second = correct();
    expect(second.corrected).toBe(0);
    expect(second.priced).toBe(0);
    expect(second.alreadyCorrected).toBe(2);
    expect(snapshot()).toBe(once);
  });

  it('rolls back to the original rows from the corrections table', () => {
    seedForRerun();
    const original = snapshot();
    correct();
    expect(snapshot()).not.toBe(original);
    const restored = getDb().transaction(() => rollbackUsageCorrection(getDb(), USAGE_CORRECTION_VERSION))();
    expect(restored).toBeGreaterThan(0);
    expect(snapshot()).toBe(original);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM usage_turn_corrections').get() as { n: number }).n).toBe(0);
  });
});
