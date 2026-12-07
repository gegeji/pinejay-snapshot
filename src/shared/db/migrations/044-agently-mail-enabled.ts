import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration044AddAgentlyMailSwitch: Migration = {
  version: 44,
  name: 'agently-mail-enabled',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existing.has('agently_mail_enabled')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN agently_mail_enabled INTEGER NOT NULL DEFAULT 0');
    }
  },
};
