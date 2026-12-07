import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';
import { migration065CreateWidgetVisualReviews } from './065-widget-visual-reviews.js';
import { migration067AddWidgetMapReviewViews } from './067-widget-map-review-views.js';

describe('migration067AddWidgetMapReviewViews', () => {
  test('adds map review kind, content digest, and camera metadata', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration034AddWidgetPngCache.up(db);
    migration064AddWidgetMarkerVerifications.up(db);
    migration065CreateWidgetVisualReviews.up(db);
    migration067AddWidgetMapReviewViews.up(db);
    const columns = db.prepare('PRAGMA table_info(widget_screenshot_captures)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(['review_kind', 'map_content_sha256', 'map_camera_json']),
    );
  });
});
