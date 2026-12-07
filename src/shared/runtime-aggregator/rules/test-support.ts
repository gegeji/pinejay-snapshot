import Database from 'better-sqlite3';

export function makeEventsDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE runtime_events (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      agent_group_id TEXT,
      session_id TEXT,
      task_id TEXT,
      causation_id TEXT,
      summary TEXT NOT NULL,
      detail_json TEXT NOT NULL
    );
    CREATE INDEX idx_runtime_events_kind_time ON runtime_events(kind, occurred_at DESC);
    CREATE TABLE agent_groups (
      id TEXT PRIMARY KEY,
      archived_at TEXT
    );
  `);
  return db;
}
