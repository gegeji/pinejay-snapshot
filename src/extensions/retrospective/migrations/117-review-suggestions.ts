import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration117CreateReviewSuggestions: Migration = {
  version: 117,
  name: 'review-suggestions',
  up(db) {
    db.exec(`
      CREATE TABLE review_suggestions (
        id TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        run_id TEXT REFERENCES review_runs(id) ON DELETE SET NULL,
        category TEXT NOT NULL
          CHECK (category IN ('fact', 'preference', 'procedure', 'behavior', 'skill_archive', 'curation')),
        body TEXT NOT NULL,
        skill_json TEXT,
        scope TEXT NOT NULL DEFAULT '',
        evidence_json TEXT NOT NULL DEFAULT '[]',
        target_id TEXT,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('suggested', 'active', 'rejected', 'expired', 'retired')),
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        repeat_count INTEGER NOT NULL DEFAULT 0 CHECK (repeat_count >= 0),
        decided_by TEXT,
        decided_at TEXT,
        expires_at TEXT NOT NULL,
        digest_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_review_suggestions_group_status ON review_suggestions(agent_group_id, status);
      CREATE UNIQUE INDEX idx_review_suggestions_live_fingerprint
        ON review_suggestions(agent_group_id, fingerprint)
        WHERE status IN ('suggested', 'active', 'rejected', 'expired');
      CREATE INDEX idx_review_suggestions_expiry ON review_suggestions(expires_at) WHERE status = 'suggested';
    `);
  },
};
