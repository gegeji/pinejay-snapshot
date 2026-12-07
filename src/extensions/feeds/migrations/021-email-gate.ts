import type { FeedMigration } from './index.js';

export const migration021CreateEmailGateResults: FeedMigration = {
  version: 21,
  name: 'email-gate',
  up(db) {
    db.exec(`
      CREATE TABLE email_gate_results (
        email_id             INTEGER PRIMARY KEY REFERENCES email_items(id) ON DELETE CASCADE,
        verdict              TEXT NOT NULL CHECK (verdict IN ('normal', 'suspicious', 'failed')),
        suspicion_kinds_json TEXT NOT NULL DEFAULT '[]',
        category             TEXT,
        deadlines_json       TEXT NOT NULL DEFAULT '[]',
        user_action          TEXT,
        model                TEXT NOT NULL,
        prompt_version       INTEGER NOT NULL,
        judged_at            TEXT NOT NULL,
        failure              TEXT,
        attempts             INTEGER NOT NULL DEFAULT 1,
        duration_ms          INTEGER,
        input_tokens         INTEGER,
        cached_input_tokens  INTEGER,
        output_tokens        INTEGER
      );
      CREATE INDEX idx_email_gate_results_verdict ON email_gate_results(verdict, judged_at);
    `);
  },
};
