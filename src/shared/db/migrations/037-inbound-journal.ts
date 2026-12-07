import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration037CreateInboundJournal: Migration = {
  version: 37,
  name: 'inbound-journal',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_journal (
        idem_key            TEXT PRIMARY KEY,
        channel_type        TEXT NOT NULL,
        platform_id         TEXT NOT NULL,
        thread_id           TEXT,
        platform_message_id TEXT NOT NULL,
        payload             TEXT NOT NULL,
        status              TEXT NOT NULL DEFAULT 'received'
                            CHECK(status IN ('received','replaying','committed','dead')),
        owner               TEXT,
        attempts            INTEGER NOT NULL DEFAULT 0,
        last_error          TEXT,
        received_at         TEXT NOT NULL,
        committed_at        TEXT
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_inbound_journal_pending
        ON inbound_journal(received_at)
        WHERE status IN ('received','replaying');
    `);
  },
};
