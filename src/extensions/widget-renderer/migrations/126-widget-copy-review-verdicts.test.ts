import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { runMigrations } from '../../../shared/db/migrations/index.js';

describe('migration126 widget copy review verdicts', () => {
  test('adds nullable copy-tone columns that accept only pass or revise', () => {
    const db = new BetterSqlite3(':memory:');
    runMigrations(db);

    const columns = db.prepare('PRAGMA table_info(widget_visual_reviews)').all() as Array<{
      name: string;
      notnull: number;
      dflt_value: unknown;
    }>;
    const copy = columns.filter((column) => column.name.startsWith('copy_'));
    expect(copy.map((column) => [column.name, column.notnull, column.dflt_value])).toEqual([
      ['copy_status', 0, null],
      ['copy_justification', 0, null],
    ]);
    const check = db.prepare(`SELECT sql FROM sqlite_master WHERE name='widget_visual_reviews'`).get() as {
      sql: string;
    };
    expect(check.sql).toContain("copy_status IN ('pass', 'revise')");
    db.close();
  });
});
