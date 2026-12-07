import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration027CreateRuntimeEvents: Migration = {
  version: 27,
  name: 'runtime-events',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_events (
        id             TEXT PRIMARY KEY,
        kind           TEXT NOT NULL,
        severity       TEXT NOT NULL CHECK (severity IN ('info','warn','error','critical')),
        occurred_at    TEXT NOT NULL,
        agent_group_id TEXT,
        session_id     TEXT,
        task_id        TEXT,
        causation_id   TEXT,
        summary        TEXT NOT NULL,
        detail_json    TEXT NOT NULL DEFAULT '{}',
        created_at     TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_runtime_events_occurred_at
        ON runtime_events(occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_events_severity_time
        ON runtime_events(severity, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_events_session_time
        ON runtime_events(session_id, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_events_agent_group_time
        ON runtime_events(agent_group_id, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_events_kind_time
        ON runtime_events(kind, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runtime_events_causation
        ON runtime_events(causation_id) WHERE causation_id IS NOT NULL;
    `);
  },
};
