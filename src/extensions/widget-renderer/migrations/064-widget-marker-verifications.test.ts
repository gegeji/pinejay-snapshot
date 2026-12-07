import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';

describe('migration 064 — version-bound widget marker verification', () => {
  test('adds HTML/state cache identity and immutable receipt storage', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration034AddWidgetPngCache.up(db);
    migration064AddWidgetMarkerVerifications.up(db);

    const widgetColumns = db.prepare('PRAGMA table_info(widgets)').all() as Array<{ name: string }>;
    const names = widgetColumns.map((column) => column.name);
    expect(names).toContain('html_revision');
    expect(names).toContain('png_cached_html_revision');
    expect(names).toContain('png_cached_state_version');

    const receiptColumns = db.prepare('PRAGMA table_info(widget_marker_verifications)').all() as Array<{
      name: string;
    }>;
    expect(receiptColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['widget_id', 'html_revision', 'state_version', 'status', 'receipt_json', 'created_at']),
    );
  });
});
