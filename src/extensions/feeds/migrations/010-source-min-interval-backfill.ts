import type { FeedMigration } from './index.js';
import { FEED_SOURCE_KINDS, defaultMinIntervalSecondsForKind } from '../backoff.js';

export const migration010BackfillSourceMinInterval: FeedMigration = {
  version: 10,
  name: 'source-min-interval-backfill',
  up(db) {
    const cols = db.prepare(`PRAGMA table_info(feed_sources)`).all() as Array<{ name: string }>;
    if (cols.length === 0) return;
    if (!cols.some((c) => c.name === 'min_interval_seconds')) return;

    const caseClauses = FEED_SOURCE_KINDS.map((k) => `WHEN '${k}' THEN ${defaultMinIntervalSecondsForKind(k)}`).join(
      ' ',
    );

    db.exec(`
      UPDATE feed_sources
      SET min_interval_seconds = CASE kind ${caseClauses} ELSE 1800 END
      WHERE min_interval_seconds IS NULL
    `);
  },
};
