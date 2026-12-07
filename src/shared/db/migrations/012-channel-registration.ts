import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration012AddChannelDenialAndPendingChannelApprovals: Migration = {
  version: 12,
  name: 'channel-registration',
  up: (db: Database.Database) => {
    const cols = db.prepare("PRAGMA table_info('messaging_groups')").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'denied_at')) {
      db.exec(`ALTER TABLE messaging_groups ADD COLUMN denied_at TEXT`);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_channel_approvals (
        messaging_group_id   TEXT PRIMARY KEY REFERENCES messaging_groups(id),
        agent_group_id       TEXT NOT NULL REFERENCES agent_groups(id),
        original_message     TEXT NOT NULL,
        approver_user_id     TEXT NOT NULL,
        created_at           TEXT NOT NULL
      );
    `);
  },
};
