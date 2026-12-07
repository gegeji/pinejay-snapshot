import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration141CreateWordbankBackfillState: Migration = {
  version: 141,
  name: 'wordbank-backfill',
  up(db) {
    db.exec(`
      CREATE TABLE wordbank_backfill_segments (
        segment_key TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        turn_from INTEGER NOT NULL,
        turn_to INTEGER NOT NULL,
        first_message_id TEXT NOT NULL,
        discussed_at TEXT NOT NULL,
        ended_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'stopped')),
        trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'nightly')),
        attempts INTEGER NOT NULL DEFAULT 0,
        task_id TEXT UNIQUE,
        run_agent_group_id TEXT,
        run_session_id TEXT,
        queued_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        entries_saved INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        error TEXT
      );
      CREATE INDEX idx_wordbank_backfill_status ON wordbank_backfill_segments(status);
      CREATE TABLE wordbank_backfill_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        set_at TEXT NOT NULL
      );
    `);
  },
};
