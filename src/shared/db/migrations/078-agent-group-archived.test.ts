import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration001CreateInitialSchema } from './001-initial.js';
import { migration078AddAgentGroupArchivedAt } from './078-agent-group-archived.js';

describe('migration078AddAgentGroupArchivedAt agent-group-archived', () => {
  it('adds a nullable archived_at column that defaults NULL on existing and new rows', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migration001CreateInitialSchema.up(db);
    db.prepare("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('pre', 'Pre', 'pre', 't')").run();

    migration078AddAgentGroupArchivedAt.up(db);

    db.prepare("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('post', 'Post', 'post', 't')").run();

    expect(db.prepare('SELECT archived_at FROM agent_groups WHERE id = ?').get('pre')).toEqual({
      archived_at: null,
    });
    expect(db.prepare('SELECT archived_at FROM agent_groups WHERE id = ?').get('post')).toEqual({
      archived_at: null,
    });

    db.prepare('UPDATE agent_groups SET archived_at = ? WHERE id = ?').run('2026-08-01T00:00:00Z', 'post');
    expect(db.prepare('SELECT archived_at FROM agent_groups WHERE id = ?').get('post')).toEqual({
      archived_at: '2026-08-01T00:00:00Z',
    });
    db.close();
  });
});
