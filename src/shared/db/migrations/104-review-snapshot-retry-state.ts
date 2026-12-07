import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration104CreateReviewSnapshotRetries: Migration = {
  version: 104,
  name: 'review-snapshot-retry-state',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_snapshot_retries (
        session_id             TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        snapshot_seq           INTEGER NOT NULL CHECK (snapshot_seq >= 0),
        verifier_revision      TEXT NOT NULL,
        status                 TEXT NOT NULL CHECK (status IN ('retrying', 'blocked', 'exhausted')),
        attempts               INTEGER NOT NULL CHECK (attempts >= 0),
        last_error_class       TEXT NOT NULL,
        last_error             TEXT,
        next_retry_at          TEXT,
        last_reopened_reason   TEXT,
        created_at             TEXT NOT NULL,
        updated_at             TEXT NOT NULL,
        PRIMARY KEY (session_id, snapshot_seq)
      );

      CREATE INDEX IF NOT EXISTS idx_review_snapshot_retries_eligibility
        ON review_snapshot_retries(status, next_retry_at, updated_at);

      CREATE TABLE IF NOT EXISTS review_snapshot_retry_transitions (
        id                     TEXT PRIMARY KEY,
        session_id             TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        snapshot_seq           INTEGER NOT NULL CHECK (snapshot_seq >= 0),
        from_status            TEXT,
        to_status              TEXT,
        reason                 TEXT NOT NULL,
        attempts               INTEGER,
        error_class            TEXT,
        occurred_at            TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_review_snapshot_retry_transitions_snapshot
        ON review_snapshot_retry_transitions(session_id, snapshot_seq, occurred_at, id);
    `);
  },
};
