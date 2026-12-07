import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

import { log } from '../../log.js';

interface LegacyRow {
  id: string;
  trigger_rules: string | null;
  response_scope: string | null;
}

function backfill(row: LegacyRow): {
  engage_mode: 'pattern' | 'mention' | 'mention-sticky';
  engage_pattern: string | null;
  sender_scope: 'all' | 'known';
  ignored_message_policy: 'drop' | 'accumulate';
} {
  let parsed: Record<string, unknown> = {};
  if (row.trigger_rules) {
    try {
      parsed = JSON.parse(row.trigger_rules) as Record<string, unknown>;
    } catch {}
  }

  const pattern = typeof parsed.pattern === 'string' && parsed.pattern.length > 0 ? (parsed.pattern as string) : null;
  const requiresTrigger = parsed.requiresTrigger;

  let engage_mode: 'pattern' | 'mention' | 'mention-sticky' = 'mention';
  let engage_pattern: string | null = null;
  if (pattern) {
    engage_mode = 'pattern';
    engage_pattern = pattern;
  } else if (requiresTrigger === false || row.response_scope === 'all') {
    engage_mode = 'pattern';
    engage_pattern = '.';
  }

  const sender_scope: 'all' | 'known' = row.response_scope === 'allowlisted' ? 'known' : 'all';

  return { engage_mode, engage_pattern, sender_scope, ignored_message_policy: 'drop' };
}

export const migration010ReplaceTriggerRulesWithEngageModes: Migration = {
  version: 10,
  name: 'engage-modes',
  up: (db: Database.Database) => {
    db.exec(`
      ALTER TABLE messaging_group_agents ADD COLUMN engage_mode            TEXT;
      ALTER TABLE messaging_group_agents ADD COLUMN engage_pattern         TEXT;
      ALTER TABLE messaging_group_agents ADD COLUMN sender_scope           TEXT;
      ALTER TABLE messaging_group_agents ADD COLUMN ignored_message_policy TEXT;
    `);

    const rows = db
      .prepare('SELECT id, trigger_rules, response_scope FROM messaging_group_agents')
      .all() as LegacyRow[];
    const update = db.prepare(
      `UPDATE messaging_group_agents
         SET engage_mode            = ?,
             engage_pattern         = ?,
             sender_scope           = ?,
             ignored_message_policy = ?
       WHERE id = ?`,
    );
    for (const row of rows) {
      const v = backfill(row);
      update.run(v.engage_mode, v.engage_pattern, v.sender_scope, v.ignored_message_policy, row.id);
    }

    db.exec(`
      ALTER TABLE messaging_group_agents DROP COLUMN trigger_rules;
      ALTER TABLE messaging_group_agents DROP COLUMN response_scope;
    `);

    log.info('engage-modes migration: backfilled rows', { count: rows.length });
  },
};
