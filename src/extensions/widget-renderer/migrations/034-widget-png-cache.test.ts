import { describe, test, expect } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';

describe('migration 034 — widget png cache columns', () => {
  test('adds png_cache + png_cached_at columns', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration034AddWidgetPngCache.up(db);
    const cols = db.prepare('PRAGMA table_info(widgets)').all() as Array<{ name: string; type: string }>;
    const png = cols.find((c) => c.name === 'png_cache');
    const at = cols.find((c) => c.name === 'png_cached_at');
    expect(png).toBeDefined();
    expect(png?.type.toUpperCase()).toBe('BLOB');
    expect(at).toBeDefined();
    expect(at?.type.toUpperCase()).toBe('INTEGER');
  });
  test('coexists with the base state_json column', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration034AddWidgetPngCache.up(db);
    const cols = db.prepare('PRAGMA table_info(widgets)').all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name).sort();
    expect(names).toContain('state_json');
    expect(names).toContain('png_cache');
  });
});
