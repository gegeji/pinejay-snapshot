import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-core-destinations';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-core-destinations' };
});

import { closeDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import { createSession } from '../../shared/db/sessions.js';
import { inboundDbPath, initSessionFolder } from '../session/session-manager.js';
import { createDestination } from './agent-destinations.js';
import { writeDestinations } from './write-destinations.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const now = () => new Date().toISOString();
const session = { id: 'sess-1', agent_group_id: 'ag-a', messaging_group_id: 'mg-1' };

function readDestinations(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  try {
    return db
      .prepare(
        'SELECT name, display_name, type, channel_type, platform_id, agent_group_id FROM destinations ORDER BY name',
      )
      .all();
  } finally {
    db.close();
  }
}

describe('writeDestinations', () => {
  beforeEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initMigratedTestDb();
    createAgentGroup({ id: 'ag-a', name: 'Alpha', folder: 'alpha', created_at: now() });
    createAgentGroup({ id: 'ag-b', name: 'Beta', folder: 'beta', created_at: now() });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'telegram',
      platform_id: 'chat-1',
      name: 'Family chat',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    createSession({
      id: 'sess-1',
      agent_group_id: 'ag-a',
      messaging_group_id: 'mg-1',
      thread_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
    initSessionFolder('ag-a', 'sess-1');
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('projects channel and agent destinations into the session database', () => {
    createDestination({
      agent_group_id: 'ag-a',
      local_name: 'family',
      target_type: 'channel',
      target_id: 'mg-1',
      created_at: now(),
    });
    createDestination({
      agent_group_id: 'ag-a',
      local_name: 'beta',
      target_type: 'agent',
      target_id: 'ag-b',
      created_at: now(),
    });

    writeDestinations(session);

    expect(readDestinations('ag-a', 'sess-1')).toEqual([
      {
        name: 'beta',
        display_name: 'Beta',
        type: 'agent',
        channel_type: null,
        platform_id: null,
        agent_group_id: 'ag-b',
      },
      {
        name: 'family',
        display_name: 'Family chat',
        type: 'channel',
        channel_type: 'telegram',
        platform_id: 'chat-1',
        agent_group_id: null,
      },
    ]);
  });

  it('replaces the previous projection and skips targets that no longer exist', () => {
    createDestination({
      agent_group_id: 'ag-a',
      local_name: 'family',
      target_type: 'channel',
      target_id: 'mg-1',
      created_at: now(),
    });
    writeDestinations(session);
    expect(readDestinations('ag-a', 'sess-1')).toHaveLength(1);

    createDestination({
      agent_group_id: 'ag-a',
      local_name: 'ghost',
      target_type: 'channel',
      target_id: 'mg-missing',
      created_at: now(),
    });
    writeDestinations(session);
    expect(readDestinations('ag-a', 'sess-1').map((row) => (row as { name: string }).name)).toEqual(['family']);
  });

  it('lists the other chats wired to the group for a group without a destination scope', () => {
    createMessagingGroup({
      id: 'mg-2',
      channel_type: 'telegram',
      platform_id: 'chat-2',
      name: 'Work chat',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
    createDestination({
      agent_group_id: 'ag-a',
      local_name: 'family',
      target_type: 'channel',
      target_id: 'mg-1',
      created_at: now(),
    });
    createDestination({
      agent_group_id: 'ag-a',
      local_name: 'work',
      target_type: 'channel',
      target_id: 'mg-2',
      created_at: now(),
    });

    writeDestinations(session);

    expect(readDestinations('ag-a', 'sess-1').map((row) => (row as { name: string }).name)).toEqual(['family', 'work']);
  });

  it('leaves a session without its database alone', () => {
    expect(() => writeDestinations({ ...session, id: 'sess-without-db' })).not.toThrow();
  });
});
