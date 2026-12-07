import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { migration036CreateKanbanTables } from './036-kanban.js';

describe('migration 036: kanban', () => {
  it('creates kanban tables idempotently with the expected columns', () => {
    const db = new Database(':memory:');
    migration036CreateKanbanTables.up(db);
    migration036CreateKanbanTables.up(db); // idempotent

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'kanban_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      'kanban_boards',
      'kanban_task_comments',
      'kanban_task_events',
      'kanban_task_links',
      'kanban_tasks',
    ]);

    const taskCols = (db.prepare("PRAGMA table_info('kanban_tasks')").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(taskCols).toEqual(
      expect.arrayContaining([
        'id',
        'board_id',
        'status',
        'title',
        'body',
        'role',
        'workspace_kind',
        'priority',
        'claim_session_id',
        'worktree_path',
        'branch_name',
        'pr_url',
        'summary',
        'error',
        'retry_count',
        'retry_budget',
        'metadata_json',
        'created_at',
        'updated_at',
      ]),
    );

    const tasksIndexes = db.prepare("PRAGMA index_list('kanban_tasks')").all() as Array<{ name: string }>;
    expect(tasksIndexes.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_kanban_tasks_board_status']));

    const linksIndexes = db.prepare("PRAGMA index_list('kanban_task_links')").all() as Array<{ name: string }>;
    expect(linksIndexes.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_kanban_links_child']));

    const commentsIndexes = db.prepare("PRAGMA index_list('kanban_task_comments')").all() as Array<{ name: string }>;
    expect(commentsIndexes.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_kanban_comments_task']));

    const eventsIndexes = db.prepare("PRAGMA index_list('kanban_task_events')").all() as Array<{ name: string }>;
    expect(eventsIndexes.map((i) => i.name)).toEqual(expect.arrayContaining(['idx_kanban_events_task']));

    db.close();
  });

  it('enforces the status CHECK constraint', () => {
    const db = new Database(':memory:');
    migration036CreateKanbanTables.up(db);
    db.prepare(
      `INSERT INTO kanban_boards (id, slug, default_branch, concurrency_cap, config_json, created_at)
       VALUES ('b1','self','main',3,'{}','2026-05-30T00:00:00Z')`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO kanban_tasks (id, board_id, status, title, created_at, updated_at)
           VALUES ('t1','b1','bogus','x','2026-05-30T00:00:00Z','2026-05-30T00:00:00Z')`,
        )
        .run(),
    ).toThrow(/CHECK/);
    db.close();
  });

  it('enforces the role CHECK constraint', () => {
    const db = new Database(':memory:');
    migration036CreateKanbanTables.up(db);
    db.prepare(
      `INSERT INTO kanban_boards (id, slug, default_branch, concurrency_cap, config_json, created_at)
       VALUES ('b2','self2','main',3,'{}','2026-05-30T00:00:00Z')`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO kanban_tasks (id, board_id, status, title, role, workspace_kind, created_at, updated_at)
           VALUES ('t2','b2','triage','x','invalid','worktree','2026-05-30T00:00:00Z','2026-05-30T00:00:00Z')`,
        )
        .run(),
    ).toThrow(/CHECK/);
    db.close();
  });

  it('enforces the workspace_kind CHECK constraint', () => {
    const db = new Database(':memory:');
    migration036CreateKanbanTables.up(db);
    db.prepare(
      `INSERT INTO kanban_boards (id, slug, default_branch, concurrency_cap, config_json, created_at)
       VALUES ('b3','self3','main',3,'{}','2026-05-30T00:00:00Z')`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO kanban_tasks (id, board_id, status, title, role, workspace_kind, created_at, updated_at)
           VALUES ('t3','b3','triage','x','coder','invalid','2026-05-30T00:00:00Z','2026-05-30T00:00:00Z')`,
        )
        .run(),
    ).toThrow(/CHECK/);
    db.close();
  });
});
