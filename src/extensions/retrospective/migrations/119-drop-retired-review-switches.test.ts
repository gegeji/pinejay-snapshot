import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../../../shared/db/index.js';
import { migrations } from '../../../shared/db/migrations/index.js';
import { migration119DropRetiredReviewSwitches, RETIRED_REVIEW_COLUMNS } from './119-drop-retired-review-switches.js';

function columns(): string[] {
  return (getDb().prepare(`SELECT name FROM pragma_table_info('agent_groups')`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

beforeEach(() => {
  initTestDb();
});

afterEach(() => {
  closeDb();
});

describe('migration 119: drop retired review switches', () => {
  it('drops the columns and keeps every row and the remaining switches', () => {
    for (const migration of migrations) if (migration.version < 119) migration.up(getDb());
    getDb()
      .prepare(
        `INSERT INTO agent_groups (id, name, folder, agent_provider, created_at, review_fork_enabled, curator_enabled)
         VALUES ('g', 'G', 'g', NULL, '2026-01-01', 0, 0)`,
      )
      .run();
    expect(columns()).toEqual(expect.arrayContaining([...RETIRED_REVIEW_COLUMNS]));
    const schema = (
      getDb().prepare(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type != 'table'`).all() as {
        sql: string;
      }[]
    )
      .map((row) => row.sql)
      .join('\n');
    for (const column of RETIRED_REVIEW_COLUMNS) expect(schema).not.toContain(column);

    migration119DropRetiredReviewSwitches.up(getDb());

    const after = columns();
    for (const column of RETIRED_REVIEW_COLUMNS) expect(after).not.toContain(column);
    expect(
      getDb().prepare('SELECT review_fork_enabled, curator_enabled FROM agent_groups WHERE id = ?').get('g'),
    ).toEqual({
      review_fork_enabled: 0,
      curator_enabled: 0,
    });
    expect(() => migration119DropRetiredReviewSwitches.up(getDb())).not.toThrow();
  });

  it('runs in the full chain', () => {
    runMigrations(getDb());
    for (const column of RETIRED_REVIEW_COLUMNS) expect(columns()).not.toContain(column);
  });

  it('leaves no reader of the dropped columns outside migrations', () => {
    const root = path.resolve(__dirname, '../../../..');
    const offenders: string[] = [];
    const pattern = new RegExp(`\\b(?:${RETIRED_REVIEW_COLUMNS.join('|')})\\b`);
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'migrations') continue;
          walk(full);
        } else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (pattern.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
        }
      }
    };
    for (const dir of ['src', 'container/agent-runner/src', 'web/src', 'scripts']) walk(path.join(root, dir));
    expect(offenders).toEqual([]);
  });
});
