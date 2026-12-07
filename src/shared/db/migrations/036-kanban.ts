import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration036CreateKanbanTables: Migration = {
  version: 36,
  name: 'kanban',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kanban_boards (
        id              TEXT PRIMARY KEY,
        slug            TEXT NOT NULL UNIQUE,
        repo_path       TEXT,
        default_branch  TEXT NOT NULL DEFAULT 'main',
        concurrency_cap INTEGER NOT NULL DEFAULT 3,
        config_json     TEXT NOT NULL DEFAULT '{}',
        created_at      TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kanban_tasks (
        id               TEXT PRIMARY KEY,
        board_id         TEXT NOT NULL REFERENCES kanban_boards(id),
        status           TEXT NOT NULL DEFAULT 'triage'
                          CHECK(status IN ('triage','todo','ready','running','blocked','review','done','archived')),
        title            TEXT NOT NULL,
        body             TEXT NOT NULL DEFAULT '',
        role             TEXT NOT NULL DEFAULT 'coder'
                          CHECK(role IN ('planner','coder','reviewer')),
        workspace_kind   TEXT NOT NULL DEFAULT 'worktree'
                          CHECK(workspace_kind IN ('scratch','dir','worktree')),
        priority         INTEGER NOT NULL DEFAULT 0,
        claim_session_id TEXT,
        worktree_path    TEXT,
        branch_name      TEXT,
        pr_url           TEXT,
        summary          TEXT,
        error            TEXT,
        retry_count      INTEGER NOT NULL DEFAULT 0,
        retry_budget     INTEGER NOT NULL DEFAULT 2,
        metadata_json    TEXT NOT NULL DEFAULT '{}',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kanban_tasks_board_status ON kanban_tasks(board_id, status);

      CREATE TABLE IF NOT EXISTS kanban_task_links (
        parent_id TEXT NOT NULL REFERENCES kanban_tasks(id),
        child_id  TEXT NOT NULL REFERENCES kanban_tasks(id),
        PRIMARY KEY(parent_id, child_id)
      );
      CREATE INDEX IF NOT EXISTS idx_kanban_links_child ON kanban_task_links(child_id);

      CREATE TABLE IF NOT EXISTS kanban_task_comments (
        id         TEXT PRIMARY KEY,
        task_id    TEXT NOT NULL REFERENCES kanban_tasks(id),
        author     TEXT NOT NULL,
        body       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kanban_comments_task ON kanban_task_comments(task_id);

      CREATE TABLE IF NOT EXISTS kanban_task_events (
        id         TEXT PRIMARY KEY,
        task_id    TEXT NOT NULL REFERENCES kanban_tasks(id),
        event      TEXT NOT NULL,
        data_json  TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kanban_events_task ON kanban_task_events(task_id);
    `);
  },
};
