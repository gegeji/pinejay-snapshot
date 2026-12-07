import type { Migration } from './index.js';
export const migration125CreateIssueInspections: Migration = {
  version: 125,
  name: 'issue-inspections',
  up(db) {
    db.exec(`CREATE TABLE issue_inspections (
      id TEXT PRIMARY KEY, issue_key TEXT NOT NULL, started_at TEXT NOT NULL,
      finished_at TEXT, task_finished_at TEXT, automatic INTEGER NOT NULL, status TEXT NOT NULL,
      session_id TEXT, task_id TEXT, bundle_json TEXT NOT NULL,
      conclusion_json TEXT, error TEXT
    );
    CREATE INDEX issue_inspections_history ON issue_inspections(issue_key, started_at DESC);
    CREATE UNIQUE INDEX issue_inspections_running ON issue_inspections(issue_key) WHERE task_finished_at IS NULL;`);
  },
};
