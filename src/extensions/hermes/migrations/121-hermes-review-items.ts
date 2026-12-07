import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration121CreateHermesReviewItemsAndDropSoulDestination: Migration = {
  version: 121,
  name: 'hermes-review-items',
  up(db) {
    db.exec(`
      CREATE TABLE hermes_review_items (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        pattern_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'antipattern', 'open_loop', 'repeated_work', 'contradiction',
          'drift', 'attention', 'observation', 'lookback'
        )),
        attribution TEXT CHECK (attribution IN ('infrastructure', 'instruction', 'agent_behavior')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        suggestion TEXT,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK (status IN (
          'reported', 'useful', 'wrong', 'fixed', 'dismissed', 'rejected', 'undelivered'
        )),
        reason TEXT,
        regression INTEGER NOT NULL DEFAULT 0 CHECK (regression IN (0, 1)),
        message_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      );
      CREATE INDEX idx_hermes_review_items_pattern ON hermes_review_items(pattern_key, created_at);
      CREATE INDEX idx_hermes_review_items_created ON hermes_review_items(created_at);
      CREATE INDEX idx_hermes_review_items_source ON hermes_review_items(source_message_id, pattern_key);
    `);
    const hasDestinations = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_destinations'`)
      .get();
    if (hasDestinations) {
      db.prepare(
        `DELETE FROM agent_destinations
          WHERE agent_group_id = 'hermes_agent' AND target_type = 'agent' AND target_id = 'soul_agent'`,
      ).run();
    }
  },
};
