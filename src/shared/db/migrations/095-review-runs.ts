import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration095CreateReviewRuns: Migration = {
  version: 95,
  name: 'review-runs',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_runs (
        id                    TEXT PRIMARY KEY,
        agent_group_id        TEXT NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
        session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        source                TEXT NOT NULL CHECK (source IN ('sweep', 'manual')),
        snapshot_seq          INTEGER NOT NULL CHECK (snapshot_seq >= 0),
        status                TEXT NOT NULL CHECK (status IN ('dispatched', 'running', 'settled', 'failed', 'timeout')),
        verdict               TEXT,
        provider              TEXT,
        requested_count       INTEGER NOT NULL DEFAULT 0 CHECK (requested_count >= 0),
        applied_count         INTEGER NOT NULL DEFAULT 0 CHECK (applied_count >= 0),
        staged_count          INTEGER NOT NULL DEFAULT 0 CHECK (staged_count >= 0),
        rejected_count        INTEGER NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
        reason                TEXT,
        error                 TEXT,
        report_message_id     TEXT UNIQUE,
        report_dir            TEXT,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        completed_at          TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_review_runs_group_created
        ON review_runs(agent_group_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_review_runs_session_created
        ON review_runs(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_review_runs_status_updated
        ON review_runs(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS review_changes (
        id                    TEXT PRIMARY KEY,
        run_id                TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
        ordinal               INTEGER NOT NULL CHECK (ordinal >= 0),
        target                TEXT NOT NULL,
        action                TEXT NOT NULL,
        summary               TEXT,
        reason                TEXT,
        before_hash           TEXT,
        after_hash            TEXT,
        diff_text             TEXT,
        state                 TEXT NOT NULL CHECK (state IN ('proposed', 'pending_approval', 'applied', 'rejected', 'rolled_back', 'conflict')),
        staging_id            TEXT,
        approval_id           TEXT,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        UNIQUE(run_id, ordinal)
      );

      CREATE INDEX IF NOT EXISTS idx_review_changes_run_state
        ON review_changes(run_id, state, ordinal);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_review_changes_run_staging
        ON review_changes(run_id, staging_id)
        WHERE staging_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS review_effects (
        id                    TEXT PRIMARY KEY,
        run_id                TEXT NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
        change_id             TEXT REFERENCES review_changes(id) ON DELETE CASCADE,
        kind                  TEXT NOT NULL CHECK (kind IN ('approval', 'notification', 'verification', 'rollback')),
        status                TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
        external_id           TEXT,
        payload_json          TEXT,
        last_error            TEXT,
        attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        UNIQUE(run_id, kind, change_id)
      );

      CREATE INDEX IF NOT EXISTS idx_review_effects_run_status
        ON review_effects(run_id, status, kind);

      -- SQLite treats NULLs as distinct inside a UNIQUE constraint, so rows
      -- with change_id = NULL need this partial index to stay unique.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_review_effects_run_kind_without_change
        ON review_effects(run_id, kind)
        WHERE change_id IS NULL;
    `);
  },
};
