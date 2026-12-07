import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration090AddApprovalQuestionField: Migration = {
  version: 90,
  name: 'approval-question-render-metadata',
  up(db: Database.Database) {
    db.exec(`ALTER TABLE pending_approvals ADD COLUMN question TEXT NOT NULL DEFAULT ''`);
    db.exec(`ALTER TABLE pending_channel_approvals ADD COLUMN question TEXT NOT NULL DEFAULT ''`);
    db.exec(`ALTER TABLE pending_sender_approvals ADD COLUMN question TEXT NOT NULL DEFAULT ''`);
  },
};
