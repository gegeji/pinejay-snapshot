import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { migrations, runMigrations } from '../../../shared/db/migrations/index.js';
import { migration136ReplaceWidgetDirectionsWithStyleSets } from './136-widget-style-sets.js';

function columns(db: BetterSqlite3.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
}

function tables(db: BetterSqlite3.Database): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function before136(): BetterSqlite3.Database {
  const db = new BetterSqlite3(':memory:');
  const index = migrations.indexOf(migration136ReplaceWidgetDirectionsWithStyleSets);
  expect(index).toBeGreaterThan(0);
  db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied TEXT NOT NULL)');
  const skip = db.prepare(`INSERT INTO schema_version (version, name, applied) VALUES (?, ?, 'later')`);
  migrations.slice(index).forEach((migration, offset) => skip.run(100_000 + offset, migration.name));
  runMigrations(db);
  expect(columns(db, 'widgets')).toEqual(expect.arrayContaining(['direction_json', 'direction_constraints_json']));
  db.prepare(
    `INSERT INTO widgets (id, created_by_agent_group, created_at, title, html, status, direction_json, direction_constraints_json)
     VALUES ('widget_old', 'g', 0, 'Old', '<p>old</p>', 'published', '{"paper":"white"}', '{"constraints":[]}')`,
  ).run();
  db.prepare(
    `INSERT INTO widget_direction_draws (id, agent_group_id, seed, topic, drawn_json, constraints_json, created_at, updated_at)
     VALUES ('direction_old', 'g', 'seed-old', 'topic', '[]', '[]', 0, 0)`,
  ).run();
  db.prepare(
    `INSERT INTO widget_direction_choices (id, agent_group_id, seed, candidates_json, selected_index, created_at)
     VALUES ('choice_old', 'g', 'seed-choice', '[]', 0, 0)`,
  ).run();
  return db;
}

describe('migration136ReplaceWidgetDirectionsWithStyleSets widget style sets', () => {
  test('drops the per-dimension draw with its data and keeps existing widgets', () => {
    const db = before136();
    db.prepare(`DELETE FROM schema_version WHERE name=?`).run(migration136ReplaceWidgetDirectionsWithStyleSets.name);
    runMigrations(db);

    expect(tables(db)).not.toContain('widget_direction_draws');
    expect(tables(db)).not.toContain('widget_direction_choices');
    const widgetColumns = columns(db, 'widgets');
    expect(widgetColumns).not.toContain('direction_json');
    expect(widgetColumns).not.toContain('direction_constraints_json');
    expect(widgetColumns).toEqual(expect.arrayContaining(['style_json', 'design_case_json', 'bold_move_dropped']));
    expect(db.prepare(`SELECT id, style_json, design_case_json, bold_move_dropped FROM widgets`).all()).toEqual([
      { id: 'widget_old', style_json: null, design_case_json: null, bold_move_dropped: 0 },
    ]);
    expect(tables(db)).toEqual(expect.arrayContaining(['widget_style_draws', 'widget_style_checks']));
    db.close();
  });

  test('a draw has a unique seed, and each draw is replaced by at most one redraw', () => {
    const db = new BetterSqlite3(':memory:');
    runMigrations(db);
    const insert = db.prepare(
      `INSERT INTO widget_style_draws (id, agent_group_id, seed, topic, category, style_set_id, redraw_of, created_at, updated_at)
       VALUES (?, 'g', ?, 'topic', 'process-structure', 'journal', ?, 0, 0)`,
    );
    insert.run('style_a', 'seed-a', null);
    expect(() => insert.run('style_b', 'seed-a', null)).toThrow(/UNIQUE/);
    insert.run('style_b', 'seed-b', 'style_a');
    expect(() => insert.run('style_c', 'seed-c', 'style_a')).toThrow(/UNIQUE/);
    insert.run('style_d', 'seed-d', null);
    db.close();
  });

  test('a check run records its pass as 0 or 1', () => {
    const db = new BetterSqlite3(':memory:');
    runMigrations(db);
    db.prepare(
      `INSERT INTO widgets (id, created_by_agent_group, created_at, title, html, status) VALUES ('widget_a', 'g', 0, 'A', '', 'draft')`,
    ).run();
    const insert = db.prepare(
      `INSERT INTO widget_style_checks (id, widget_id, html_revision, passed, results_json, created_at) VALUES (?, 'widget_a', 1, ?, '[]', 0)`,
    );
    insert.run('stylecheck_a', 1);
    expect(() => insert.run('stylecheck_b', 2)).toThrow(/CHECK/);
    db.close();
  });
});
