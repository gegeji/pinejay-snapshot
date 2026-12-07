import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';
import { migration056AddWidgetSoftDelete } from './056-widget-soft-delete.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';
import { migration065CreateWidgetVisualReviews } from './065-widget-visual-reviews.js';

describe('migration065CreateWidgetVisualReviews widget visual reviews', () => {
  test('creates immutable screenshot and three-dimension review tables', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration034AddWidgetPngCache.up(db);
    migration056AddWidgetSoftDelete.up(db);
    migration064AddWidgetMarkerVerifications.up(db);
    migration065CreateWidgetVisualReviews.up(db);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'widget_%review%' OR name='widget_screenshot_captures'",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name).sort()).toEqual(['widget_screenshot_captures', 'widget_visual_reviews']);
    db.close();
  });
});
