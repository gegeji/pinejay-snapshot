import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../shared/config.js', async () => {
  const actual = await vi.importActual('../../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cli-members' };
});

const TEST_DIR = '/tmp/nanoclaw-test-cli-members';

import { closeDb } from '../../../shared/db/index.js';
import { getDb } from '../../../shared/db/connection.js';
import { createAgentGroup } from '../../../shared/db/agent-groups.js';
import { dispatch } from '../../../core/cli/dispatch.js';
import { membersResource } from './members.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

installCliRegistry({ resources: [membersResource] });

function now(): string {
  return new Date().toISOString();
}

function insertUser(id: string): void {
  getDb().prepare('INSERT INTO users (id, kind, created_at) VALUES (?, ?, ?)').run(id, 'tg', now());
}

describe('members add/remove', () => {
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

  describe('add', () => {
    it('rejects a missing --user', async () => {
      const resp = await dispatch({ id: '1', command: 'members-add', args: { group: 'ag1' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--user is required');
    });

    it('rejects a missing --group', async () => {
      const resp = await dispatch({ id: '1', command: 'members-add', args: { user: 'u1' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--group is required');
    });

    it('inserts the membership row and returns it', async () => {
      const resp = await dispatch(
        { id: '1', command: 'members-add', args: { user: 'u1', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(true);
      if (resp.ok) {
        expect(resp.data).toMatchObject({ user_id: 'u1', agent_group_id: 'ag1' });
      }
      const rows = getDb().prepare('SELECT user_id, agent_group_id FROM agent_group_members').all();
      expect(rows).toEqual([{ user_id: 'u1', agent_group_id: 'ag1' }]);
    });

    it('is idempotent — adding the same membership twice does not duplicate or error', async () => {
      const args = { user: 'u1', group: 'ag1' };
      const resp1 = await dispatch({ id: '1', command: 'members-add', args }, { caller: 'host' });
      const resp2 = await dispatch({ id: '2', command: 'members-add', args }, { caller: 'host' });

      expect(resp1.ok).toBe(true);
      expect(resp2.ok).toBe(true);
      const rows = getDb().prepare('SELECT * FROM agent_group_members').all();
      expect(rows).toHaveLength(1);
    });
  });

  describe('remove', () => {
    it('rejects a missing --user', async () => {
      const resp = await dispatch({ id: '1', command: 'members-remove', args: { group: 'ag1' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--user is required');
    });

    it('rejects a missing --group', async () => {
      const resp = await dispatch({ id: '1', command: 'members-remove', args: { user: 'u1' } }, { caller: 'host' });
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('--group is required');
    });

    it('errors when the membership does not exist', async () => {
      const resp = await dispatch(
        { id: '1', command: 'members-remove', args: { user: 'u1', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.message).toContain('member not found');
    });

    it('deletes an existing membership row', async () => {
      await dispatch({ id: '1', command: 'members-add', args: { user: 'u1', group: 'ag1' } }, { caller: 'host' });

      const resp = await dispatch(
        { id: '2', command: 'members-remove', args: { user: 'u1', group: 'ag1' } },
        { caller: 'host' },
      );
      expect(resp.ok).toBe(true);
      if (resp.ok) {
        expect(resp.data).toMatchObject({ removed: { user_id: 'u1', agent_group_id: 'ag1' } });
      }
      const rows = getDb().prepare('SELECT * FROM agent_group_members').all();
      expect(rows).toHaveLength(0);
    });
  });
});
