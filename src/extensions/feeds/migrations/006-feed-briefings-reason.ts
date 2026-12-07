import type { FeedMigration } from './index.js';

export const migration006AddFeedBriefingReason: FeedMigration = {
  version: 6,
  name: 'feed-briefings-reason',
  up(db) {
    const cols = db.prepare(`PRAGMA table_info(feed_briefings)`).all() as Array<{ name: string }>;
    if (cols.length === 0) return;
    if (cols.some((c) => c.name === 'reason')) return;
    db.exec(`ALTER TABLE feed_briefings ADD COLUMN reason TEXT`);
  },
};
