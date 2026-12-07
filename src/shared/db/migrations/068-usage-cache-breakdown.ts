import type Database from 'better-sqlite3';

import { cacheTokensFromUsageJson } from '../usage-breakdown.js';
import type { Migration } from './index.js';

export const migration068AddAndBackfillUsageCacheTokens: Migration = {
  version: 68,
  name: 'usage-cache-breakdown',
  up(db: Database.Database) {
    const columns = new Set(
      (db.prepare(`PRAGMA table_info(usage_turns)`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!columns.has('cache_read_tokens')) db.exec(`ALTER TABLE usage_turns ADD COLUMN cache_read_tokens INTEGER`);
    if (!columns.has('cache_write_tokens')) db.exec(`ALTER TABLE usage_turns ADD COLUMN cache_write_tokens INTEGER`);

    // better-sqlite3 does not allow a write statement to run on the same
    // connection while a read iterator from that connection is still open.
    const updates: Array<{ id: number; cacheReadTokens: number | null; cacheWriteTokens: number | null }> = [];
    for (const row of db
      .prepare(`SELECT id, usage_json FROM usage_turns WHERE usage_json IS NOT NULL`)
      .iterate() as IterableIterator<{ id: number; usage_json: string | null }>) {
      const cache = cacheTokensFromUsageJson(row.usage_json);
      if (cache.cacheReadTokens === null && cache.cacheWriteTokens === null) continue;
      updates.push({ id: row.id, cacheReadTokens: cache.cacheReadTokens, cacheWriteTokens: cache.cacheWriteTokens });
    }
    const update = db.prepare(
      `UPDATE usage_turns
          SET cache_read_tokens = ?, cache_write_tokens = ?
        WHERE id = ?`,
    );
    const backfill = db.transaction(() => {
      for (const row of updates) {
        update.run(row.cacheReadTokens, row.cacheWriteTokens, row.id);
      }
    });
    backfill();
  },
};
