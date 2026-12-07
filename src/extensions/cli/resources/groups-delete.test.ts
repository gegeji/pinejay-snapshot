import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../shared/config.js', async () => {
  const actual = await vi.importActual('../../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cli-groups-delete' };
});

const TEST_DIR = '/tmp/nanoclaw-test-cli-groups-delete';

import { closeDb } from '../../../shared/db/index.js';
import { getDb } from '../../../shared/db/connection.js';
import { createAgentGroup } from '../../../shared/db/agent-groups.js';
import { dispatch } from '../../../core/cli/dispatch.js';
import { groupsResource } from './groups.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

installCliRegistry({ resources: [groupsResource] });

function now(): string {
  return new Date().toISOString();
}

function seedGroup(id: string): void {
  createAgentGroup({ id, name: id, folder: id, created_at: now() });
}

describe('groups delete cascade', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const db = initMigratedTestDb();
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('deletes a group that owns a logical channel instead of failing on the foreign key', async () => {
    seedGroup('doomed');
    const db = getDb();
    db.prepare(
      `INSERT INTO logical_channels (id, name, kind, agent_group_id, created_at)
       VALUES ('lc-doomed', 'lc-doomed', 'front', 'doomed', ?)`,
    ).run(now());

    const resp = await dispatch({ id: '1', command: 'groups-delete', args: { id: 'doomed' } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toMatchObject({ deleted: 'doomed', removed: { logical_channels: 1 } });
    }
    expect(db.prepare('SELECT count(*) AS n FROM agent_groups WHERE id = ?').get('doomed')).toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM logical_channels').get()).toEqual({ n: 0 });
  });

  it('reports the footprint it removed', async () => {
    seedGroup('counted');
    const db = getDb();
    db.prepare(
      `INSERT INTO sessions (id, agent_group_id, status, created_at)
       VALUES ('s-1', 'counted', 'active', ?)`,
    ).run(now());
    db.prepare('INSERT INTO users (id, kind, created_at) VALUES (?, ?, ?)').run('tg:1', 'tg', now());
    db.prepare(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_at, granted_by)
       VALUES ('tg:1', 'admin', 'counted', ?, NULL)`,
    ).run(now());

    const resp = await dispatch({ id: '1', command: 'groups-delete', args: { id: 'counted' } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toMatchObject({ removed: { sessions: 1, user_roles: 1 } });
    }
  });

  it('still rejects an unknown id rather than reporting a no-op delete', async () => {
    const resp = await dispatch({ id: '1', command: 'groups-delete', args: { id: 'nope' } }, { caller: 'host' });
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('group not found');
  });
});
