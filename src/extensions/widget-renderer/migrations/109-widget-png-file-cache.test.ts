import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';
import { migration056AddWidgetSoftDelete } from './056-widget-soft-delete.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';
import { migration109MoveWidgetPngCacheToFiles } from './109-widget-png-file-cache.js';

describe('migration 109 — widget PNGs leave the central database', () => {
  test('drops the PNG bytes and resets cache identity, keeping every widget row', () => {
    const db = new BetterSqlite3(':memory:');
    for (const m of [
      migration031CreateWidgets,
      migration034AddWidgetPngCache,
      migration056AddWidgetSoftDelete,
      migration064AddWidgetMarkerVerifications,
    ])
      m.up(db);
    const insert = db.prepare(
      `INSERT INTO widgets (id, created_by_agent_group, html, created_at, png_cache, png_cached_at,
                            png_cached_html_revision, png_cached_state_version, deleted_at)
       VALUES (?, 'g', '<p>x</p>', 1, ?, 2, 1, 0, ?)`,
    );
    insert.run('widget_live', Buffer.alloc(200_000, 1), null);
    insert.run('widget_tombstone', Buffer.alloc(200_000, 2), 3);

    migration109MoveWidgetPngCacheToFiles.up(db);

    const columns = (db.prepare('PRAGMA table_info(widgets)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).not.toContain('png_cache');
    expect(columns).toContain('png_sha256');
    const rows = db
      .prepare(
        `SELECT id, png_sha256, png_cached_at, png_cached_html_revision, png_cached_state_version, html
         FROM widgets ORDER BY id`,
      )
      .all();
    expect(rows).toEqual([
      {
        id: 'widget_live',
        png_sha256: null,
        png_cached_at: null,
        png_cached_html_revision: null,
        png_cached_state_version: null,
        html: '<p>x</p>',
      },
      {
        id: 'widget_tombstone',
        png_sha256: null,
        png_cached_at: null,
        png_cached_html_revision: null,
        png_cached_state_version: null,
        html: '<p>x</p>',
      },
    ]);
    expect(db.pragma('freelist_count', { simple: true })).toBeGreaterThan(0);
  });
});
