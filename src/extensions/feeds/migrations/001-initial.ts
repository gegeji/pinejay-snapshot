import type { FeedMigration } from './index.js';

export const migration001CreateFeedSchema: FeedMigration = {
  version: 1,
  name: 'initial-feed-schema',
  up(db) {
    db.exec(`
      CREATE TABLE feed_sources (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        kind          TEXT NOT NULL CHECK (kind IN ('x_home','x_user','x_list','rss','podcast')),
        identifier    TEXT NOT NULL,
        display_name  TEXT,
        category      TEXT,
        weight        REAL NOT NULL DEFAULT 1.0,
        enabled       INTEGER NOT NULL DEFAULT 1,
        added_at      TEXT NOT NULL,
        UNIQUE(kind, identifier)
      );

      CREATE TABLE feed_state (
        source_id           INTEGER PRIMARY KEY REFERENCES feed_sources(id) ON DELETE CASCADE,
        last_cursor         TEXT,
        last_modified       TEXT,
        last_fetch_at       TEXT,
        last_fetch_status   TEXT NOT NULL CHECK (last_fetch_status IN ('ok','retry','dead')),
        last_fetch_error    TEXT,
        consecutive_fails   INTEGER NOT NULL DEFAULT 0,
        next_fetch_at       TEXT,
        jina_profile_hash   TEXT
      );

      CREATE TABLE feed_items (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id     INTEGER NOT NULL REFERENCES feed_sources(id) ON DELETE CASCADE,
        external_id   TEXT NOT NULL,
        url           TEXT,
        author        TEXT,
        title         TEXT,
        body          TEXT NOT NULL,
        posted_at     TEXT,
        fetched_at    TEXT NOT NULL,
        is_retweet    INTEGER,
        is_reply      INTEGER,
        linked_urls   TEXT,
        status        TEXT NOT NULL CHECK (status IN ('pending','scored','briefed','expired')),
        UNIQUE(source_id, external_id)
      );
      CREATE INDEX idx_feed_items_status_fetched ON feed_items(status, fetched_at);

      CREATE TABLE feed_briefings (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        briefing_date     TEXT NOT NULL UNIQUE,
        sent_at           TEXT NOT NULL,
        channel_msg_ref   TEXT,
        content_md        TEXT NOT NULL,
        item_count        INTEGER NOT NULL,
        exploration_count INTEGER NOT NULL,
        silent            INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE feed_scores (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id         INTEGER NOT NULL REFERENCES feed_items(id) ON DELETE CASCADE,
        score           REAL NOT NULL,
        in_pool         INTEGER NOT NULL,
        recommendation  TEXT,
        reason          TEXT,
        model_used      TEXT NOT NULL,
        tier            INTEGER NOT NULL CHECK (tier IN (1, 2)),
        scored_at       TEXT NOT NULL,
        briefing_id     INTEGER REFERENCES feed_briefings(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_feed_scores_in_pool ON feed_scores(in_pool, scored_at);
      CREATE INDEX idx_feed_scores_briefing ON feed_scores(briefing_id);
    `);
  },
};
