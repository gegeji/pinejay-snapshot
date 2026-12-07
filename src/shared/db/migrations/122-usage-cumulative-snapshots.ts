import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration122AddUsageSnapshotColumns: Migration = {
  version: 122,
  name: 'usage-cumulative-snapshots',
  up(db: Database.Database) {
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(usage_turns)`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!columns.has('provider_session_id')) db.exec(`ALTER TABLE usage_turns ADD COLUMN provider_session_id TEXT`);
    if (!columns.has('cumulative_cost_usd')) db.exec(`ALTER TABLE usage_turns ADD COLUMN cumulative_cost_usd REAL`);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_usage_provider_session
         ON usage_turns(provider, provider_session_id, created_at)`,
    );
  },
};
