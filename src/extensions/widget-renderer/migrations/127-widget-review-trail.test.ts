import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { runMigrations } from '../../../shared/db/migrations/index.js';

describe('migration127 widget review trail', () => {
  test('adds the trail tables and marks earlier reviews as recorded without feedback', () => {
    const db = new BetterSqlite3(':memory:');
    runMigrations(db);
    const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(
      (row) => row.name,
    );
    for (const table of [
      'widget_review_html_snapshots',
      'widget_review_state_snapshots',
      'widget_review_feedback',
      'widget_feedback_responses',
      'widget_feedback_checks',
    ]) {
      expect(tables).toContain(table);
    }
    const reviewColumns = db.prepare('PRAGMA table_info(widget_visual_reviews)').all() as Array<{
      name: string;
      dflt_value: unknown;
    }>;
    expect(reviewColumns.find((column) => column.name === 'feedback_recorded')?.dflt_value).toBe('0');
    const captureColumns = (
      db.prepare('PRAGMA table_info(widget_screenshot_captures)').all() as { name: string }[]
    ).map((column) => column.name);
    expect(captureColumns).toEqual(expect.arrayContaining(['state_sha256', 'view_label']));
    const feedback = db.prepare(`SELECT sql FROM sqlite_master WHERE name='widget_review_feedback'`).get() as {
      sql: string;
    };
    expect(feedback.sql).toContain("kind IN ('blocking', 'advice')");
    db.close();
  });
});
