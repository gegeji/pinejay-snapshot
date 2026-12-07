import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../index.js';
import { migrations } from './index.js';
import { migration028AddSkillCuratorSettings } from './028-skill-manage.js';

beforeEach(() => {
  initTestDb();
  for (const migration of migrations) if (migration.version < 119) migration.up(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 028: skill-manage', () => {
  it('adds the six agent_groups skill-manage / curator columns with correct defaults', () => {
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as {
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }[];

    const defaults: Record<string, string> = {
      skill_manage_enabled: '1',
      curator_enabled: '1',
      curator_cron: "'0 11 * * 0'",
      curator_drop_age_days: '30',
      skill_usage_retention_days: '90',
    };

    for (const [colName, expectedDefault] of Object.entries(defaults)) {
      const col = cols.find((c) => c.name === colName);
      expect(col, `column ${colName} should exist`).toBeDefined();
      expect(String(col!.dflt_value), `${colName} default`).toBe(expectedDefault);
      expect(col!.notnull, `${colName} NOT NULL`).toBe(1);
    }

    const lastFired = cols.find((c) => c.name === 'last_curator_fired_at');
    expect(lastFired, 'last_curator_fired_at should exist').toBeDefined();
    expect(lastFired!.notnull, 'last_curator_fired_at must be nullable').toBe(0);
    expect(lastFired!.dflt_value, 'last_curator_fired_at default').toBeNull();
  });

  it('inserting a minimal agent_groups row populates all six defaults', () => {
    const db = getDb();

    db.prepare(
      `INSERT INTO agent_groups (id, name, folder, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run('test-group', 'test-group', 'test-group', new Date().toISOString());

    const row = db.prepare('SELECT * FROM agent_groups WHERE id = ?').get('test-group') as Record<string, unknown>;
    expect(row).toBeDefined();
    expect(row.skill_manage_enabled).toBe(1);
    expect(row.curator_enabled).toBe(1);
    expect(row.curator_cron).toBe('0 11 * * 0');
    expect(row.curator_drop_age_days).toBe(30);
    expect(row.skill_usage_retention_days).toBe(90);
    expect(row.last_curator_fired_at).toBeNull();
  });

  it('is idempotent — running the migration body twice does not throw', () => {
    migration028AddSkillCuratorSettings.up(getDb());
    migration028AddSkillCuratorSettings.up(getDb());
    const cols = getDb().prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'skill_manage_enabled')).toHaveLength(1);
  });
});
