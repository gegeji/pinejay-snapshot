import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { up } from '../db/migrations/029-runtime-event-acks.js';
import { runAggregatorTick, type EmitFn } from './tick.js';
import type { AggregatorRule, RuleCandidate } from './rule.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  up(db);
  return db;
}

function fakeCandidate(dedupeKey: string): RuleCandidate {
  return {
    detail: {
      kind: 'aggregator.silent-streak',
      seriesId: 'X',
      streakN: 3,
      taskIds: [],
      windowStartedAt: '',
      windowEndedAt: '',
    },
    severity: 'warn',
    agentGroupId: null,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: 'fake',
    dedupeKey,
    dedupeWindowMs: 24 * 3600 * 1000,
  };
}

describe('runAggregatorTick', () => {
  it('emits candidates from all rules', async () => {
    const db = makeDb();
    const emitted: RuleCandidate[] = [];
    const emit: EmitFn = async (c) => {
      emitted.push(c);
    };

    const rules: AggregatorRule[] = [
      { name: 'r1', detect: () => [fakeCandidate('k1')] },
      { name: 'r2', detect: () => [fakeCandidate('k2'), fakeCandidate('k3')] },
    ];

    await runAggregatorTick({ db, rules, emit, now: new Date('2026-05-17T00:00:00Z') });
    expect(emitted.map((c) => c.dedupeKey)).toEqual(['k1', 'k2', 'k3']);
  });

  it('suppresses re-emit within ack window for same dedupeKey', async () => {
    const db = makeDb();
    const emitted: RuleCandidate[] = [];
    const emit: EmitFn = async (c) => {
      emitted.push(c);
    };
    const rules: AggregatorRule[] = [{ name: 'r1', detect: () => [fakeCandidate('k1')] }];

    await runAggregatorTick({ db, rules, emit, now: new Date('2026-05-17T00:00:00Z') });
    await runAggregatorTick({ db, rules, emit, now: new Date('2026-05-17T12:00:00Z') });
    expect(emitted).toHaveLength(1);
  });

  it('re-emits after ack window expires', async () => {
    const db = makeDb();
    const emitted: RuleCandidate[] = [];
    const emit: EmitFn = async (c) => {
      emitted.push(c);
    };
    const rules: AggregatorRule[] = [{ name: 'r1', detect: () => [fakeCandidate('k1')] }];

    await runAggregatorTick({ db, rules, emit, now: new Date('2026-05-17T00:00:00Z') });
    await runAggregatorTick({ db, rules, emit, now: new Date('2026-05-18T01:00:00Z') });
    expect(emitted).toHaveLength(2);
  });

  it('continues other rules when one rule throws', async () => {
    const db = makeDb();
    const emitted: RuleCandidate[] = [];
    const emit: EmitFn = async (c) => {
      emitted.push(c);
    };
    const rules: AggregatorRule[] = [
      {
        name: 'bad',
        detect: () => {
          throw new Error('boom');
        },
      },
      { name: 'good', detect: () => [fakeCandidate('k1')] },
    ];

    await runAggregatorTick({ db, rules, emit, now: new Date('2026-05-17T00:00:00Z') });
    expect(emitted.map((c) => c.dedupeKey)).toEqual(['k1']);
  });
});
