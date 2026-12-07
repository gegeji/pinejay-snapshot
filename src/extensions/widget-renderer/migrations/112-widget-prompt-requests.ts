import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration112CreateWidgetPromptRequests: Migration = {
  version: 112,
  name: 'widget-prompt-requests',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_prompt_requests (
        message_id     TEXT PRIMARY KEY,
        widget_id      TEXT NOT NULL REFERENCES widgets(id),
        agent_group_id TEXT NOT NULL,
        session_id     TEXT NOT NULL,
        requested_at   TEXT NOT NULL
      );
      CREATE INDEX idx_widget_prompt_requests_widget ON widget_prompt_requests(widget_id, requested_at);
    `);
  },
};
