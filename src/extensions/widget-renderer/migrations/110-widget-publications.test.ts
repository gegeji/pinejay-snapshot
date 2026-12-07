import { describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { migration031CreateWidgets } from './031-widgets.js';
import { migration034AddWidgetPngCache } from './034-widget-png-cache.js';
import { migration056AddWidgetSoftDelete } from './056-widget-soft-delete.js';
import { migration064AddWidgetMarkerVerifications } from './064-widget-marker-verifications.js';
import { migration065CreateWidgetVisualReviews } from './065-widget-visual-reviews.js';
import { migration066CreateWidgetRouteVerifications } from './066-widget-route-verifications.js';
import { migration067AddWidgetMapReviewViews } from './067-widget-map-review-views.js';
import { migration069AddWidgetStyleReviewVerdicts } from './069-widget-style-review-verdicts.js';
import { migration109MoveWidgetPngCacheToFiles } from './109-widget-png-file-cache.js';
import { backfillWidgetPublications, migration110AddWidgetPublicationsAndStatus } from './110-widget-publications.js';

function legacyDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(':memory:');
  for (const m of [
    migration031CreateWidgets,
    migration034AddWidgetPngCache,
    migration056AddWidgetSoftDelete,
    migration064AddWidgetMarkerVerifications,
    migration065CreateWidgetVisualReviews,
    migration066CreateWidgetRouteVerifications,
    migration067AddWidgetMapReviewViews,
    migration069AddWidgetStyleReviewVerdicts,
    migration109MoveWidgetPngCacheToFiles,
  ]) {
    m.up(db);
  }
  const insert = db.prepare(
    `INSERT INTO widgets (id, created_by_session, created_by_agent_group, created_at, html, html_revision,
                          is_streaming, finalized_at, deleted_at, state_json, state_version, png_sha256)
     VALUES (?, 'sess', 'g', 10, ?, ?, ?, ?, ?, ?, ?, 'old-cache')`,
  );
  insert.run('widget_draft', '<p>draft</p>', 1, 1, null, null, null, 0);
  insert.run('widget_reviewed', '<p>reviewed</p>', 2, 0, 50, null, '{"view":"c"}', 3);
  insert.run('widget_unreviewed', '<p>plain</p>', 1, 0, 60, null, null, 0);
  insert.run('widget_reaped', '', 1, 0, null, 70, null, 0);
  insert.run('widget_published_deleted', '', 1, 0, 80, 90, null, 0);
  insert.run('widget_no_timestamp', '<p>odd</p>', 1, 0, null, null, null, 0);
  const capture = db.prepare(
    `INSERT INTO widget_screenshot_captures (id, widget_id, html_revision, state_version, png_sha256, captured_at)
     VALUES (?, 'widget_reviewed', 2, ?, ?, ?)`,
  );
  const review = db.prepare(
    `INSERT INTO widget_visual_reviews (screenshot_id, widget_id, html_revision, state_version, overall_status,
       design_status, design_justification, information_status, information_justification,
       aesthetics_status, aesthetics_justification, created_at)
     VALUES (?, 'widget_reviewed', 2, ?, ?, 'pass', 'x', 'pass', 'x', ?, 'x', ?)`,
  );
  capture.run('shot_1', 1, 'sha-1', 20);
  review.run('shot_1', 1, 'pass', 'pass', 21);
  capture.run('shot_2', 2, 'sha-2', 30);
  review.run('shot_2', 2, 'pass', 'pass', 31);
  capture.run('shot_3', 3, 'sha-3', 40);
  review.run('shot_3', 3, 'revise', 'revise', 41);
  return db;
}

describe('migration 110 — widget status and publications', () => {
  test('derives one status from the three legacy columns and drops them', () => {
    const db = legacyDb();
    migration110AddWidgetPublicationsAndStatus.up(db);
    const statuses = Object.fromEntries(
      (db.prepare('SELECT id, status FROM widgets').all() as { id: string; status: string }[]).map((r) => [
        r.id,
        r.status,
      ]),
    );
    expect(statuses).toEqual({
      widget_draft: 'draft',
      widget_reviewed: 'published',
      widget_unreviewed: 'published',
      widget_reaped: 'deleted',
      widget_published_deleted: 'deleted',
      widget_no_timestamp: 'published',
    });
    const columns = (db.prepare('PRAGMA table_info(widgets)').all() as { name: string }[]).map((c) => c.name);
    for (const dropped of [
      'is_streaming',
      'finalized_at',
      'png_sha256',
      'png_cached_at',
      'png_cached_html_revision',
      'png_cached_state_version',
    ]) {
      expect(columns).not.toContain(dropped);
    }
    expect(columns).toContain('deleted_at');
    expect(() => db.prepare(`UPDATE widgets SET status='finalized' WHERE id='widget_draft'`).run()).toThrow(/CHECK/);
  });

  test('backfills one marked publication per widget the old code treated as published', () => {
    const db = legacyDb();
    migration110AddWidgetPublicationsAndStatus.up(db);
    const rows = db
      .prepare(
        `SELECT widget_id, html_revision, state_version, html_snapshot, state_snapshot, png_sha256,
                review_id, session_id, published_at, backfilled
         FROM widget_publications ORDER BY widget_id`,
      )
      .all() as any[];
    const reviewId = (
      db.prepare(`SELECT id FROM widget_visual_reviews WHERE screenshot_id='shot_2'`).get() as { id: number }
    ).id;
    expect(rows).toEqual([
      {
        widget_id: 'widget_no_timestamp',
        html_revision: 1,
        state_version: 0,
        html_snapshot: '<p>odd</p>',
        state_snapshot: null,
        png_sha256: null,
        review_id: null,
        session_id: 'sess',
        published_at: 10,
        backfilled: 1,
      },
      {
        widget_id: 'widget_published_deleted',
        html_revision: 1,
        state_version: 0,
        html_snapshot: '',
        state_snapshot: null,
        png_sha256: null,
        review_id: null,
        session_id: 'sess',
        published_at: 80,
        backfilled: 1,
      },
      {
        widget_id: 'widget_reviewed',
        html_revision: 2,
        state_version: 2,
        html_snapshot: '<p>reviewed</p>',
        state_snapshot: '{"view":"c"}',
        png_sha256: 'sha-2',
        review_id: reviewId,
        session_id: 'sess',
        published_at: 50,
        backfilled: 1,
      },
      {
        widget_id: 'widget_unreviewed',
        html_revision: 1,
        state_version: 0,
        html_snapshot: '<p>plain</p>',
        state_snapshot: null,
        png_sha256: null,
        review_id: null,
        session_id: 'sess',
        published_at: 60,
        backfilled: 1,
      },
    ]);
  });

  test('the backfill is idempotent', () => {
    const db = legacyDb();
    db.exec(`
      CREATE TABLE widget_publications (
        id TEXT PRIMARY KEY, widget_id TEXT NOT NULL, html_revision INTEGER NOT NULL,
        state_version INTEGER NOT NULL, html_snapshot TEXT NOT NULL, state_snapshot TEXT,
        png_sha256 TEXT, review_id INTEGER, session_id TEXT, published_at INTEGER NOT NULL,
        backfilled INTEGER NOT NULL DEFAULT 0, rendered_png_sha256 TEXT, rendered_png_at INTEGER,
        UNIQUE (widget_id, html_revision, state_version)
      );
    `);
    expect(backfillWidgetPublications(db)).toBe(4);
    expect(backfillWidgetPublications(db)).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM widget_publications').get() as { n: number }).n).toBe(4);
  });
});
