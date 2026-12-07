import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration094CreateReviewProbeScheduleReceipts: Migration = {
  version: 94,
  name: 'review-probe-schedule-receipts',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS review_probe_schedule_receipts (
        message_out_id TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL,
        scheduled_at    TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
  },
};
