import type Database from 'better-sqlite3';
import type { AggregatorRule, RuleCandidate } from './rule.js';
import { makeAckStore } from '../db/ack-store.js';
import { log } from '../log.js';

export type EmitFn = (candidate: RuleCandidate) => Promise<void> | void;

export interface TickArgs {
  db: Database.Database;
  rules: AggregatorRule[];
  emit: EmitFn;
  now: Date;
}

export async function runAggregatorTick({ db, rules, emit, now }: TickArgs): Promise<void> {
  const ackStore = makeAckStore(db);

  for (const rule of rules) {
    let candidates: RuleCandidate[];
    try {
      candidates = rule.detect(db, now);
    } catch (err) {
      log.error('Aggregator rule threw during detect', { rule: rule.name, err });
      continue;
    }

    for (const c of candidates) {
      if (!ackStore.shouldEmit(c.dedupeKey, now)) continue;
      try {
        await emit(c);
        ackStore.markEmitted(c.dedupeKey, now, c.dedupeWindowMs);
      } catch (err) {
        log.error('Aggregator emit failed', { rule: rule.name, dedupeKey: c.dedupeKey, err });
      }
    }
  }

  ackStore.pruneExpired(now);
}
