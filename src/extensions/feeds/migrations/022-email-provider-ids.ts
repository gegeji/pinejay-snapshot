import type { FeedMigration } from './index.js';

export const migration022CreateEmailProviderIds: FeedMigration = {
  version: 22,
  name: 'email-provider-ids',
  up(db) {
    db.exec(`
      CREATE TABLE email_provider_ids (
        account     TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        email_id    INTEGER NOT NULL REFERENCES email_items(id) ON DELETE CASCADE,
        PRIMARY KEY (account, provider_id)
      );
      CREATE INDEX idx_email_provider_ids_email ON email_provider_ids(email_id);
    `);
  },
};
