import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';
import { migration053AddKanbanBoardPause } from './053-kanban-board-pause.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 053: kanban-board-pause', () => {
  it('adds kanban_boards.paused defaulting to 0 (not paused)', () => {
    const cols = getDb().prepare('PRAGMA table_info(kanban_boards)').all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];

    const col = cols.find((c) => c.name === 'paused');
    expect(col, 'paused should exist').toBeDefined();
    expect(col!.notnull).toBe(1);
    expect(String(col!.dflt_value)).toBe('0');
  });

  it('is idempotent — running the migration body twice does not throw', () => {
    const db = getDb();
    migration053AddKanbanBoardPause.up(db);
    migration053AddKanbanBoardPause.up(db);
    const cols = db.prepare('PRAGMA table_info(kanban_boards)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'paused')).toHaveLength(1);
  });

  it('does not throw when kanban_boards has already been dropped', () => {
    const db = new Database(':memory:');
    expect(() => migration053AddKanbanBoardPause.up(db)).not.toThrow();
    db.close();
  });
});
