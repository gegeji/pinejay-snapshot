import type { FeedMigration } from './index.js';

export const migration002AddDeliveryOperationIds: FeedMigration = {
  version: 2,
  name: 'delivery-operation-ids',
  up(db) {
    db.exec(`
      ALTER TABLE feed_scores ADD COLUMN operation_id TEXT;
      ALTER TABLE feed_briefings ADD COLUMN operation_id TEXT;
      CREATE UNIQUE INDEX idx_feed_scores_operation_id
        ON feed_scores(operation_id)
        WHERE operation_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_feed_briefings_operation_id
        ON feed_briefings(operation_id)
        WHERE operation_id IS NOT NULL;
    `);
  },
};
