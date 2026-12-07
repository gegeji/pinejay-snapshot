import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../../shared/config.js', async () => {
  const actual = await vi.importActual('../../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cli-destinations' };
});

const TEST_DIR = '/tmp/nanoclaw-test-cli-destinations';

import { closeDb } from '../../../shared/db/index.js';
import { createAgentGroup } from '../../../shared/db/agent-groups.js';
import { createMessagingGroup } from '../../../shared/db/messaging-groups.js';
import { createSession } from '../../../shared/db/sessions.js';
import { initSessionFolder, inboundDbPath } from '../../../core/session/session-manager.js';
import { dispatch } from '../../../core/cli/dispatch.js';
import { destinationsResource } from './destinations.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { initMigratedTestDb } from '../../../shared/db/__tests__/migrated-test-db.js';

installCliRegistry({ resources: [destinationsResource] });

function now(): string {
  return new Date().toISOString();
}

function readSessionDestinations(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db.prepare('SELECT name, type, agent_group_id FROM destinations ORDER BY name').all() as Array<{
    name: string;
    type: string;
    agent_group_id: string | null;
  }>;
  db.close();
  return rows;
}

describe('destinations CLI custom ops project to inbound.db', () => {
  const SOURCE = 'ag-source';
  const TARGET = 'ag-target';
  const MG_A = 'mg-source-1';
  const MG_B = 'mg-source-2';
  const SESSION_A = 'sess-source-1';
  const SESSION_B = 'sess-source-2';

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    createAgentGroup({ id: SOURCE, name: 'source', folder: 'source', created_at: now() });
    createAgentGroup({ id: TARGET, name: 'target', folder: 'target', created_at: now() });

    createMessagingGroup({
      id: MG_A,
      channel_type: 'cli',
      platform_id: 'local-a',
      name: 'test-mg-a',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    createMessagingGroup({
      id: MG_B,
      channel_type: 'cli',
      platform_id: 'local-b',
      name: 'test-mg-b',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });

    const sessions = [
      { sid: SESSION_A, mgId: MG_A },
      { sid: SESSION_B, mgId: MG_B },
    ];
    for (const { sid, mgId } of sessions) {
      createSession({
        id: sid,
        agent_group_id: SOURCE,
        messaging_group_id: mgId,
        thread_id: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: now(),
      });
      initSessionFolder(SOURCE, sid);
    }
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('add: projects the new destination into every active session inbound.db', async () => {
    expect(readSessionDestinations(SOURCE, SESSION_A)).toEqual([]);
    expect(readSessionDestinations(SOURCE, SESSION_B)).toEqual([]);

    const resp = await dispatch(
      {
        id: 'req-1',
        command: 'destinations-add',
        args: {
          agent_group_id: SOURCE,
          local_name: 'helper',
          target_type: 'agent',
          target_id: TARGET,
        },
      },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);

    for (const sid of [SESSION_A, SESSION_B]) {
      const rows = readSessionDestinations(SOURCE, sid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'helper', type: 'agent', agent_group_id: TARGET });
    }
  });

  it('remove: clears the destination from every active session inbound.db', async () => {
    await dispatch(
      {
        id: 'req-add',
        command: 'destinations-add',
        args: { agent_group_id: SOURCE, local_name: 'helper', target_type: 'agent', target_id: TARGET },
      },
      { caller: 'host' },
    );

    expect(readSessionDestinations(SOURCE, SESSION_A)).toHaveLength(1);
    expect(readSessionDestinations(SOURCE, SESSION_B)).toHaveLength(1);

    const resp = await dispatch(
      {
        id: 'req-remove',
        command: 'destinations-remove',
        args: { agent_group_id: SOURCE, local_name: 'helper' },
      },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    expect(readSessionDestinations(SOURCE, SESSION_A)).toEqual([]);
    expect(readSessionDestinations(SOURCE, SESSION_B)).toEqual([]);
  });
});
