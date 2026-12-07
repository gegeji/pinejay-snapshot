import type Database from 'better-sqlite3';
import type { Migration } from '../../../shared/db/migrations/index.js';

export function backfillWidgetPublications(db: Database.Database): number {
  const result = db
    .prepare(
      `INSERT INTO widget_publications (
         id, widget_id, html_revision, state_version, html_snapshot, state_snapshot,
         png_sha256, review_id, session_id, published_at, backfilled
       )
       SELECT 'pub_' || lower(hex(randomblob(16))),
              w.id,
              COALESCE(r.html_revision, w.html_revision),
              COALESCE(r.state_version, w.state_version),
              w.html,
              w.state_json,
              c.png_sha256,
              r.id,
              w.created_by_session,
              COALESCE(w.finalized_at, w.created_at),
              1
       FROM widgets w
       LEFT JOIN widget_visual_reviews r ON r.id = (
         SELECT r2.id FROM widget_visual_reviews r2
         WHERE r2.widget_id = w.id AND r2.overall_status = 'pass'
         ORDER BY r2.created_at DESC, r2.id DESC
         LIMIT 1
       )
       LEFT JOIN widget_screenshot_captures c ON c.id = r.screenshot_id
       WHERE (w.finalized_at IS NOT NULL OR (w.is_streaming = 0 AND w.deleted_at IS NULL))
         AND NOT EXISTS (SELECT 1 FROM widget_publications p WHERE p.widget_id = w.id)`,
    )
    .run();
  return result.changes;
}

export const migration110AddWidgetPublicationsAndStatus: Migration = {
  version: 110,
  name: 'widget-publications',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE widget_publications (
        id                  TEXT PRIMARY KEY,
        widget_id           TEXT NOT NULL REFERENCES widgets(id),
        html_revision       INTEGER NOT NULL,
        state_version       INTEGER NOT NULL,
        html_snapshot       TEXT NOT NULL,
        state_snapshot      TEXT,
        png_sha256          TEXT,
        review_id           INTEGER REFERENCES widget_visual_reviews(id),
        session_id          TEXT,
        published_at        INTEGER NOT NULL,
        backfilled          INTEGER NOT NULL DEFAULT 0 CHECK (backfilled IN (0, 1)),
        rendered_png_sha256 TEXT,
        rendered_png_at     INTEGER,
        UNIQUE (widget_id, html_revision, state_version)
      );
      CREATE INDEX widget_publications_latest ON widget_publications(widget_id, published_at DESC);

      ALTER TABLE widgets ADD COLUMN status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'published', 'deleted'));
      UPDATE widgets SET status = CASE
        WHEN deleted_at IS NOT NULL THEN 'deleted'
        WHEN is_streaming = 1 THEN 'draft'
        ELSE 'published'
      END;
    `);
    backfillWidgetPublications(db);
    db.exec(`
      ALTER TABLE widgets DROP COLUMN is_streaming;
      ALTER TABLE widgets DROP COLUMN finalized_at;
      ALTER TABLE widgets DROP COLUMN png_sha256;
      ALTER TABLE widgets DROP COLUMN png_cached_at;
      ALTER TABLE widgets DROP COLUMN png_cached_html_revision;
      ALTER TABLE widgets DROP COLUMN png_cached_state_version;
    `);
  },
};
