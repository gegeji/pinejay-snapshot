import type { FeedMigration } from './index.js';
export const migration015AddSourceCuration: FeedMigration = {
  version: 15,
  name: 'source-curation',
  up(db) {
    db.exec(`
      ALTER TABLE feed_items ADD COLUMN parent_item_id INTEGER;
      ALTER TABLE feed_items ADD COLUMN part_key TEXT;
      ALTER TABLE feed_items ADD COLUMN body_version TEXT;
      CREATE TABLE feed_source_documents (item_id INTEGER PRIMARY KEY REFERENCES feed_items(id) ON DELETE CASCADE, version TEXT NOT NULL, raw_body TEXT NOT NULL, fragments_json TEXT NOT NULL);
      ALTER TABLE feed_scores ADD COLUMN actual_topic TEXT NOT NULL DEFAULT 'unknown';
      ALTER TABLE feed_scores ADD COLUMN event_key TEXT;
      ALTER TABLE feed_scores ADD COLUMN new_fact TEXT;
      ALTER TABLE feed_scores ADD COLUMN evidence_complete INTEGER;
    `);
  },
};
