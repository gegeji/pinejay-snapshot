import type { FeedMigration } from './index.js';

export const migration012AddTelegraphStorage: FeedMigration = {
  version: 12,
  name: 'telegraph',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS feed_kv (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const cols = db.prepare(`PRAGMA table_info(feed_briefings)`).all() as Array<{ name: string }>;
    if (cols.length === 0) return;
    if (cols.some((c) => c.name === 'telegraph_url')) return;
    db.exec(`ALTER TABLE feed_briefings ADD COLUMN telegraph_url TEXT`);
  },
};
