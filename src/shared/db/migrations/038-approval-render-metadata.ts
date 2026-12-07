import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration038AddChannelAndSenderApprovalRenderFields: Migration = {
  version: 38,
  name: 'approval-render-metadata',
  up(db: Database.Database) {
    db.exec(`ALTER TABLE pending_channel_approvals ADD COLUMN title TEXT NOT NULL DEFAULT ''`);
    db.exec(`ALTER TABLE pending_channel_approvals ADD COLUMN options_json TEXT NOT NULL DEFAULT '[]'`);
    db.exec(`ALTER TABLE pending_sender_approvals ADD COLUMN title TEXT NOT NULL DEFAULT ''`);
    db.exec(`ALTER TABLE pending_sender_approvals ADD COLUMN options_json TEXT NOT NULL DEFAULT '[]'`);
  },
};
