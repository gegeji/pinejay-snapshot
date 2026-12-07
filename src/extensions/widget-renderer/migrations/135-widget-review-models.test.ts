import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { runMigrations } from '../../../shared/db/migrations/index.js';

describe('migration135 widget review models', () => {
  test('adds nullable reviewer and author route and model columns', () => {
    const db = new BetterSqlite3(':memory:');
    runMigrations(db);

    const columns = db.prepare('PRAGMA table_info(widget_visual_reviews)').all() as Array<{
      name: string;
      notnull: number;
      dflt_value: unknown;
    }>;
    const added = columns.filter((column) => /^(reviewer|author)_/.test(column.name));
    expect(added.map((column) => [column.name, column.notnull, column.dflt_value])).toEqual([
      ['reviewer_route', 0, null],
      ['reviewer_model', 0, null],
      ['author_route', 0, null],
      ['author_model', 0, null],
    ]);
    const sql = (
      db.prepare(`SELECT sql FROM sqlite_master WHERE name='widget_visual_reviews'`).get() as { sql: string }
    ).sql;
    expect(sql).toContain("reviewer_route IN ('codex-oauth', 'codex-api', 'claude-oauth', 'claude-api')");
    db.close();
  });
});
