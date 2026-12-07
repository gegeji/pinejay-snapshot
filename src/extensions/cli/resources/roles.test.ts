import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../shared/config.js', async () => {
  const actual = await vi.importActual('../../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cli-roles' };
});

const TEST_DIR = '/tmp/nanoclaw-test-cli-roles';

import { closeDb } from '../../../shared/db/index.js';
import { getDb } from '../../../shared/db/connection.js';
import { createAgentGroup } from '../../../shared/db/agent-groups.js';
import { dispatch } from '../../../core/cli/dispatch.js';
import { rolesResource } from './roles.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

installCliRegistry({ resources: [rolesResource] });

function now(): string {
  return new Date().toISOString();
}

function insertUser(id: string): void {
  getDb().prepare('INSERT INTO users (id, kind, created_at) VALUES (?, ?, ?)').run(id, 'tg', now());
}

describe('roles grant/revoke', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    createAgentGroup({ id: 'ag1', name: 'a', folder: 'a', created_at: now() });
    insertUser('u1');
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  describe('grant', () => {
    it('rejects a missing --user', async () => {
      const resp = await dispatch({ id: '1', command: 'roles-grant', args: { role: 'admin' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--user is required');
    });

    it('rejects a role other than owner/admin', async () => {
      const resp = await dispatch(
        { id: '1', command: 'roles-grant', args: { user: 'u1', role: 'superadmin' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--role must be owner or admin');
    });

    it('rejects an owner role scoped to a group (owner is always global)', async () => {
      const resp = await dispatch(
        { id: '1', command: 'roles-grant', args: { user: 'u1', role: 'owner', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('owner role is always global');
    });

    it('inserts the role row and returns it', async () => {
      const resp = await dispatch(
        { id: '1', command: 'roles-grant', args: { user: 'u1', role: 'admin', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(true);
      if (resp.ok) {
        expect(resp.data).toMatchObject({ user_id: 'u1', role: 'admin', agent_group_id: 'ag1' });
      }
      const rows = getDb().prepare('SELECT user_id, role, agent_group_id FROM user_roles').all();
      expect(rows).toEqual([{ user_id: 'u1', role: 'admin', agent_group_id: 'ag1' }]);
    });

    it('is idempotent — granting the same role twice does not duplicate or error', async () => {
      const args = { user: 'u1', role: 'admin', group: 'ag1' };
      const resp1 = await dispatch({ id: '1', command: 'roles-grant', args }, { caller: 'host' });
      const resp2 = await dispatch({ id: '2', command: 'roles-grant', args }, { caller: 'host' });

      expect(resp1.ok).toBe(true);
      expect(resp2.ok).toBe(true);
      const rows = getDb().prepare('SELECT * FROM user_roles').all();
      expect(rows).toHaveLength(1);
    });

    it('grants a global admin role when no --group is given', async () => {
      const resp = await dispatch(
        { id: '1', command: 'roles-grant', args: { user: 'u1', role: 'admin' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(true);
      const row = getDb().prepare('SELECT agent_group_id FROM user_roles WHERE user_id = ?').get('u1') as {
        agent_group_id: string | null;
      };
      expect(row.agent_group_id).toBeNull();
    });
  });

  describe('revoke', () => {
    it('rejects a missing --user', async () => {
      const resp = await dispatch({ id: '1', command: 'roles-revoke', args: { role: 'admin' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--user is required');
    });

    it('rejects a missing --role', async () => {
      const resp = await dispatch({ id: '1', command: 'roles-revoke', args: { user: 'u1' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--role is required');
    });

    it('errors when the role does not exist', async () => {
      const resp = await dispatch(
        { id: '1', command: 'roles-revoke', args: { user: 'u1', role: 'admin', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('role not found');
    });

    it('deletes an existing role row', async () => {
      await dispatch(
        { id: '1', command: 'roles-grant', args: { user: 'u1', role: 'admin', group: 'ag1' } },
        { caller: 'host' },
      );

      const resp = await dispatch(
        { id: '2', command: 'roles-revoke', args: { user: 'u1', role: 'admin', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(true);
      if (resp.ok) {
        expect(resp.data).toMatchObject({ revoked: { user_id: 'u1', role: 'admin', agent_group_id: 'ag1' } });
      }
      const rows = getDb().prepare('SELECT * FROM user_roles').all();
      expect(rows).toHaveLength(0);
    });

    it('does not revoke a same-user/role grant scoped to a different group', async () => {
      createAgentGroup({ id: 'ag2', name: 'b', folder: 'b', created_at: now() });
      await dispatch(
        { id: '1', command: 'roles-grant', args: { user: 'u1', role: 'admin', group: 'ag1' } },
        { caller: 'host' },
      );

      const resp = await dispatch(
        { id: '2', command: 'roles-revoke', args: { user: 'u1', role: 'admin', group: 'ag2' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('role not found');

      const rows = getDb().prepare('SELECT * FROM user_roles').all();
      expect(rows).toHaveLength(1);
    });
  });
});
