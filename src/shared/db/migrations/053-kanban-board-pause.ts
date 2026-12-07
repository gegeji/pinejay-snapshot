import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration053AddKanbanBoardPause: Migration = {
  version: 53,
  name: 'kanban-board-pause',
  up(db: Database.Database): void {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(kanban_boards)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    // PRAGMA table_info on a missing table returns [] rather than erroring, so
    // an empty result is indistinguishable from "column absent" unless checked
    // explicitly — without this, a DB whose kanban_boards was dropped (kanban
    // is fully retired) would fall through to the ALTER and throw "no such
    // table", aborting the whole migration run before 054+ apply.
    if (cols.size === 0) return;
    if (!cols.has('paused')) {
      db.exec('ALTER TABLE kanban_boards ADD COLUMN paused INTEGER NOT NULL DEFAULT 0');
    }
  },
};
