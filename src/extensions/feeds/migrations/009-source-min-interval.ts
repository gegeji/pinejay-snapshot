import type { FeedMigration } from './index.js';

export const migration009AddSourceMinInterval: FeedMigration = {
  version: 9,
  name: 'source-min-interval',
  up(db) {
    const cols = db.prepare(`PRAGMA table_info(feed_sources)`).all() as Array<{ name: string }>;
    if (cols.length === 0) return;
    if (cols.some((c) => c.name === 'min_interval_seconds')) return;
    db.exec(`ALTER TABLE feed_sources ADD COLUMN min_interval_seconds INTEGER`);
  },
};
