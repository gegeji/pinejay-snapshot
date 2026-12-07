import type { FeedMigration } from './index.js';

export const migration013AllowExternalJsonSourceKind: FeedMigration = {
  version: 13,
  name: 'external-json-source-kind',
  // Same table-rebuild constraints as migration 003: the foreign_keys pragma
  // is ignored inside applyMigrations' wrapper transaction, and with
  // enforcement on, DROP TABLE feed_sources would cascade-delete
  // feed_state/feed_items before the replacement table takes over the ids.
  transaction: false,
  up(db) {
    const tableSql = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'feed_sources'`)
      .get() as { sql: string } | undefined;
    if (!tableSql || tableSql.sql.includes('external_json')) return;

    const foreignKeysEnabled = db.pragma('foreign_keys', { simple: true }) === 1;

    try {
      db.pragma('foreign_keys = OFF');
      db.exec('BEGIN');

      db.exec(`
        CREATE TABLE feed_sources_new (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          kind          TEXT NOT NULL CHECK (kind IN ('x_home','x_user','x_list','rss','podcast','external_json')),
          identifier    TEXT NOT NULL,
          display_name  TEXT,
          category      TEXT,
          weight        REAL NOT NULL DEFAULT 1.0,
          enabled       INTEGER NOT NULL DEFAULT 1,
          added_at      TEXT NOT NULL,
          min_interval_seconds INTEGER,
          UNIQUE(kind, identifier)
        );

        INSERT INTO feed_sources_new (
          id, kind, identifier, display_name, category, weight, enabled, added_at, min_interval_seconds
        )
        SELECT id, kind, identifier, display_name, category, weight, enabled, added_at, min_interval_seconds
        FROM feed_sources;

        DROP TABLE feed_sources;
        ALTER TABLE feed_sources_new RENAME TO feed_sources;
      `);

      const foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (foreignKeyViolations.length > 0) {
        throw new Error(`feed migration 013 left foreign key violations: ${JSON.stringify(foreignKeyViolations)}`);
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
