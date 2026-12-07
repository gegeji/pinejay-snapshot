import { describe, test, expect } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';

describe('migration 031 — widgets table', () => {
  test('creates the table with primitive and state columns', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    const cols = db.prepare('PRAGMA table_info(widgets)').all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name).sort();
    expect(names).toEqual([
      'created_at',
      'created_by_agent_group',
      'created_by_session',
      'description',
      'finalized_at',
      'html',
      'id',
      'is_streaming',
      'last_updated_at',
      'state_json',
      'state_version',
      'title',
    ]);
  });
  test('creates expected indexes', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='widgets'").all() as Array<{
      name: string;
    }>;
    const names = idx.map((i) => i.name);
    expect(names).toContain('widgets_created_by_agent_group');
    expect(names).toContain('widgets_session');
  });
  test('defaults html="" and is_streaming=1', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    db.prepare(`INSERT INTO widgets (id, created_by_agent_group, created_at) VALUES (?,?,?)`).run(
      'widget_x',
      'g',
      Date.now(),
    );
    const row = db.prepare(`SELECT html, is_streaming FROM widgets WHERE id=?`).get('widget_x') as any;
    expect(row.html).toBe('');
    expect(row.is_streaming).toBe(1);
  });
});
