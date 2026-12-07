import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { runMigrations } from './index.js';

describe('migration 024-applied-feedback-operations', () => {
  it('creates applied_feedback_operations with operation_id PRIMARY KEY', () => {
    const db = new Database(':memory:');
    runMigrations(db);

    const cols = db.prepare(`PRAGMA table_info(applied_feedback_operations)`).all() as Array<{
      name: string;
      pk: number;
      notnull: number;
    }>;
    expect(cols.map((c) => c.name)).toEqual(['operation_id', 'applied_at']);
    const pk = cols.find((c) => c.name === 'operation_id');
    expect(pk?.pk).toBe(1);
    const appliedAt = cols.find((c) => c.name === 'applied_at');
    expect(appliedAt?.notnull).toBe(1);
  });

  it('rejects duplicate operation_id on insert', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const stmt = db.prepare(`INSERT INTO applied_feedback_operations (operation_id, applied_at) VALUES (?, ?)`);
    stmt.run('op-1', '2026-05-15T00:00:00.000Z');
    expect(() => stmt.run('op-1', '2026-05-15T00:00:01.000Z')).toThrow(/UNIQUE|PRIMARY KEY/);
  });

  it('records the migration in schema_version', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const row = db.prepare(`SELECT name FROM schema_version WHERE name = 'applied-feedback-operations'`).get() as
      { name: string } | undefined;
    expect(row?.name).toBe('applied-feedback-operations');
  });
});
