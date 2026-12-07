import type { FeedMigration } from './index.js';

export const migration003AllowXHomeSourceKind: FeedMigration = {
  version: 3,
  name: 'x-home-source-kind',
  // This table rebuild must run outside applyMigrations' transaction wrapper.
  // SQLite ignores PRAGMA foreign_keys changes while a transaction is active;
  // with enforcement still on, DROP TABLE feed_sources follows ON DELETE
  // CASCADE and wipes feed_state/feed_items rows before the replacement table
  // can take over the same ids.
  transaction: false,
  up(db) {
    const foreignKeysEnabled = db.pragma('foreign_keys', { simple: true }) === 1;

    try {
      db.pragma('foreign_keys = OFF');
      db.exec('BEGIN');

      db.exec(`
        CREATE TABLE feed_sources_new (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          kind          TEXT NOT NULL CHECK (kind IN ('x_home','x_user','x_list','rss','podcast')),
          identifier    TEXT NOT NULL,
          display_name  TEXT,
          category      TEXT,
          weight        REAL NOT NULL DEFAULT 1.0,
          enabled       INTEGER NOT NULL DEFAULT 1,
          added_at      TEXT NOT NULL,
          UNIQUE(kind, identifier)
        );

        INSERT INTO feed_sources_new (
          id, kind, identifier, display_name, category, weight, enabled, added_at
        )
        SELECT id, kind, identifier, display_name, category, weight, enabled, added_at
        FROM feed_sources;

        DROP TABLE feed_sources;
        ALTER TABLE feed_sources_new RENAME TO feed_sources;
      `);

      const foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (foreignKeyViolations.length > 0) {
        throw new Error(`feed migration 003 left foreign key violations: ${JSON.stringify(foreignKeyViolations)}`);
      }

      db.exec('COMMIT');
    } catch (error) {
      if (db.inTransaction) {
        db.exec('ROLLBACK');
      }
      throw error;
    } finally {
      db.pragma(`foreign_keys = ${foreignKeysEnabled ? 'ON' : 'OFF'}`);
    }
  },
};
