import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration051CreateUsageTurns } from './051-usage-turns.js';
import { migration068AddAndBackfillUsageCacheTokens } from './068-usage-cache-breakdown.js';

describe('migration068AddAndBackfillUsageCacheTokens', () => {
  it('adds nullable cache columns and backfills only valid provider breakdowns', () => {
    const db = new Database(':memory:');
    migration051CreateUsageTurns.up(db);
    const insert = db.prepare(
      `INSERT INTO usage_turns
         (usage_uuid, created_at, agent_group_id, session_id, usage_json)
       VALUES (?, '2026-07-24T00:00:00Z', 'g', 's', ?)`,
    );
    insert.run(
      'claude',
      '{"breakdown":[{"key":"cache_read_input_tokens","value":120},{"key":"cache_creation_input_tokens","value":15}]}',
    );
    insert.run('codex', '{"breakdown":[{"key":"cached_input_tokens","value":90}]}');
    insert.run('truncated', '{"breakdown":…[truncated]');
    db.prepare(
      `INSERT INTO usage_turns (usage_uuid, created_at, agent_group_id, session_id, usage_json)
       VALUES ('no-usage-json', '2026-07-24T00:00:00Z', 'g', 's', NULL)`,
    ).run();

    migration068AddAndBackfillUsageCacheTokens.up(db);

    const rows = db
      .prepare(`SELECT usage_uuid, cache_read_tokens, cache_write_tokens FROM usage_turns ORDER BY id`)
      .all() as Array<{ usage_uuid: string; cache_read_tokens: number | null; cache_write_tokens: number | null }>;
    expect(rows).toEqual([
      { usage_uuid: 'claude', cache_read_tokens: 120, cache_write_tokens: 15 },
      { usage_uuid: 'codex', cache_read_tokens: 90, cache_write_tokens: null },
      { usage_uuid: 'truncated', cache_read_tokens: null, cache_write_tokens: null },
      { usage_uuid: 'no-usage-json', cache_read_tokens: null, cache_write_tokens: null },
    ]);

    db.close();
  });
});
