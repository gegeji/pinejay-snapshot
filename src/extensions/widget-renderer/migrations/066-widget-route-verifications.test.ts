import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';
import { migration066CreateWidgetRouteVerifications } from './066-widget-route-verifications.js';

describe('migration066CreateWidgetRouteVerifications', () => {
  test('creates the route verification receipt table', () => {
    const db = new BetterSqlite3(':memory:');
    migration031CreateWidgets.up(db);
    migration064AddWidgetMarkerVerifications.up(db);
    migration066CreateWidgetRouteVerifications.up(db);
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='widget_route_verifications'")
      .get();
    expect(table).toEqual({ name: 'widget_route_verifications' });
  });
});
