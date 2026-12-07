import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration028AddSkillCuratorSettings: Migration = {
  version: 28,
  name: 'skill-manage',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>).map((c) => c.name),
    );

    const additions: Array<[string, string]> = [
      ['skill_manage_enabled', `INTEGER NOT NULL DEFAULT 1`],
      ['curator_enabled', `INTEGER NOT NULL DEFAULT 1`],
      ['curator_cron', `TEXT NOT NULL DEFAULT '0 11 * * 0'`],
      ['curator_drop_age_days', `INTEGER NOT NULL DEFAULT 30`],
      ['skill_usage_retention_days', `INTEGER NOT NULL DEFAULT 90`],
      ['last_curator_fired_at', `TEXT`],
    ];

    for (const [name, decl] of additions) {
      if (existing.has(name)) continue;
      db.exec(`ALTER TABLE agent_groups ADD COLUMN ${name} ${decl}`);
    }
  },
};
