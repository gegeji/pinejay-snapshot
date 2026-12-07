import type Database from 'better-sqlite3';

import { PENDING_ELIGIBLE_PREDICATE } from './pending-eligibility.js';

export const DEFAULT_EXPIRY_MAX_POST_AGE_DAYS = 7;

export interface FeedExpirySweepResult {
  disabledSourceExpired: number;
  ageExpired: number;
}

export interface FeedExpirySweepOptions {
  now?: Date;
  maxPostAgeDays?: number;
}

export function countScorerEligiblePending(db: Database.Database, opts: FeedExpirySweepOptions = {}): number {
  const maxPostAgeDays = opts.maxPostAgeDays ?? DEFAULT_EXPIRY_MAX_POST_AGE_DAYS;
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - maxPostAgeDays * 24 * 60 * 60 * 1000).toISOString();
  const row = db
    .prepare(
      `
        SELECT COUNT(*) AS count
        FROM feed_items
        JOIN feed_sources ON feed_sources.id = feed_items.source_id
        WHERE feed_items.status = 'pending'
          AND feed_sources.enabled = 1
          AND (${PENDING_ELIGIBLE_PREDICATE})
      `,
    )
    .get({ cutoff }) as { count: number };
  return row.count;
}

export function runFeedExpirySweep(db: Database.Database, opts: FeedExpirySweepOptions = {}): FeedExpirySweepResult {
  const maxPostAgeDays = opts.maxPostAgeDays ?? DEFAULT_EXPIRY_MAX_POST_AGE_DAYS;
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - maxPostAgeDays * 24 * 60 * 60 * 1000).toISOString();

  const expireDisabled = db.prepare(
    `
      UPDATE feed_items
         SET status = 'expired'
       WHERE status = 'pending'
         AND source_id IN (SELECT id FROM feed_sources WHERE enabled = 0)
    `,
  );
  const expireAged = db.prepare(
    `
      UPDATE feed_items
         SET status = 'expired'
       WHERE status = 'pending'
         AND id IN (
           SELECT feed_items.id
           FROM feed_items
           JOIN feed_sources ON feed_sources.id = feed_items.source_id
           WHERE feed_items.status = 'pending'
             AND feed_sources.enabled = 1
             AND NOT (${PENDING_ELIGIBLE_PREDICATE})
         )
    `,
  );

  const run = db.transaction(() => {
    const disabledSourceExpired = expireDisabled.run().changes;
    const ageExpired = expireAged.run({ cutoff }).changes;
    return { disabledSourceExpired, ageExpired };
  });

  return run() as FeedExpirySweepResult;
}
