import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration125CreateHermesReviewTrail: Migration = {
  version: 125,
  name: 'hermes-review-trail',
  up(db) {
    db.exec(`
      CREATE TABLE hermes_review_runs (
        run_id TEXT PRIMARY KEY,
        session_id TEXT,
        task_id TEXT,
        due_at TEXT,
        started_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'submitted', 'incomplete', 'prepare_failed', 'legacy')),
        input_json TEXT,
        bundle_sha256 TEXT,
        digest_sha256 TEXT,
        judgment_json TEXT,
        conclusion TEXT,
        submitted_at TEXT,
        settled_at TEXT,
        incomplete_reason TEXT
      );
      CREATE INDEX idx_hermes_review_runs_started ON hermes_review_runs(started_at);
      CREATE INDEX idx_hermes_review_runs_open ON hermes_review_runs(session_id, settled_at);

      CREATE TABLE hermes_review_reads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES hermes_review_runs(run_id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        tool TEXT NOT NULL CHECK (tool IN ('review_bundle_section', 'review_thread_messages')),
        params_json TEXT NOT NULL,
        target TEXT,
        thread_id TEXT,
        rows_returned INTEGER NOT NULL,
        truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
        error TEXT
      );
      CREATE INDEX idx_hermes_review_reads_run ON hermes_review_reads(run_id, at);
      CREATE INDEX idx_hermes_review_reads_thread ON hermes_review_reads(run_id, thread_id);

      CREATE INDEX idx_hermes_review_items_run ON hermes_review_items(run_id, created_at);
    `);
    db.prepare(
      `INSERT OR IGNORE INTO hermes_review_runs (run_id, started_at, status)
       SELECT run_id,
              substr(run_id, 1, 4) || '-' || substr(run_id, 5, 2) || '-' || substr(run_id, 7, 2) || 'T' ||
              substr(run_id, 10, 2) || ':' || substr(run_id, 12, 2) || ':' || substr(run_id, 14, 2) || '.000Z',
              'legacy'
         FROM hermes_review_items
        WHERE run_id GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]'
        GROUP BY run_id`,
    ).run();
  },
};
