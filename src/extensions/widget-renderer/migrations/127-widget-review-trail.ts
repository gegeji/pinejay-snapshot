import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration127CreateWidgetReviewTrail: Migration = {
  version: 127,
  name: 'widget-review-trail',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_review_html_snapshots (
        widget_id     TEXT NOT NULL REFERENCES widgets(id),
        html_revision INTEGER NOT NULL,
        html          TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        PRIMARY KEY (widget_id, html_revision)
      );

      CREATE TABLE widget_review_state_snapshots (
        widget_id    TEXT NOT NULL REFERENCES widgets(id),
        state_sha256 TEXT NOT NULL,
        state_json   TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        PRIMARY KEY (widget_id, state_sha256)
      );

      ALTER TABLE widget_screenshot_captures ADD COLUMN state_sha256 TEXT;
      ALTER TABLE widget_screenshot_captures ADD COLUMN view_label TEXT;

      ALTER TABLE widget_visual_reviews ADD COLUMN feedback_recorded INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE widget_visual_reviews ADD COLUMN view_screenshot_ids_json TEXT;

      CREATE TABLE widget_review_feedback (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        widget_id  TEXT NOT NULL REFERENCES widgets(id),
        review_id  INTEGER NOT NULL REFERENCES widget_visual_reviews(id),
        seq        INTEGER NOT NULL,
        dimension  TEXT NOT NULL CHECK (dimension IN (
          'design', 'informationAccuracy', 'aesthetics', 'kindClassification',
          'styleCompliance', 'copyTone', 'designLayer'
        )),
        kind       TEXT NOT NULL CHECK (kind IN ('blocking', 'advice')),
        text       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (widget_id, seq)
      );
      CREATE INDEX idx_widget_review_feedback_review ON widget_review_feedback(review_id);

      CREATE TABLE widget_feedback_responses (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        feedback_id    INTEGER NOT NULL REFERENCES widget_review_feedback(id),
        widget_id      TEXT NOT NULL REFERENCES widgets(id),
        decision       TEXT NOT NULL CHECK (decision IN ('adopt', 'decline', 'dispute')),
        note           TEXT NOT NULL,
        source         TEXT NOT NULL CHECK (source IN ('revision', 'publication')),
        html_revision  INTEGER NOT NULL,
        state_version  INTEGER NOT NULL,
        publication_id TEXT REFERENCES widget_publications(id),
        created_at     INTEGER NOT NULL
      );
      CREATE INDEX idx_widget_feedback_responses_feedback ON widget_feedback_responses(feedback_id);

      CREATE TABLE widget_feedback_checks (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        feedback_id   INTEGER NOT NULL REFERENCES widget_review_feedback(id),
        response_id   INTEGER NOT NULL REFERENCES widget_feedback_responses(id),
        review_id     INTEGER NOT NULL REFERENCES widget_visual_reviews(id),
        outcome       TEXT NOT NULL CHECK (outcome IN (
          'implemented', 'not_implemented', 'reason_accepted', 'reason_rejected'
        )),
        justification TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        UNIQUE (response_id)
      );
      CREATE INDEX idx_widget_feedback_checks_feedback ON widget_feedback_checks(feedback_id);
    `);
  },
};
