import fs from 'fs';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { instructionFilePath, LOCAL_INSTRUCTIONS_FILE } from '../../shared/groups-host/agent-instruction-files.js';

const testPaths = vi.hoisted(() => {
  const root = `/tmp/nanoclaw-cli-creation-${process.pid}`;
  return { root, groups: `${root}/groups`, data: `${root}/data` };
});

const mocks = vi.hoisted(() => ({
  writeDestinations: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return {
    ...actual,
    GROUPS_DIR: testPaths.groups,
    DATA_DIR: testPaths.data,
    getProviderModelDefaults: () => ({ codex: 'gpt-test', claude: 'claude-test' }),
  };
});

vi.mock('../../core/container/container-runner.js', () => ({
  buildAgentGroupImage: vi.fn(),
  killContainer: vi.fn(),
  wakeContainer: vi.fn(),
}));

vi.mock('../../core/container/container-restart.js', () => ({ restartAgentGroupContainers: vi.fn() }));

vi.mock('../../core/destinations/write-destinations.js', () => ({
  writeDestinations: (...args: unknown[]) => mocks.writeDestinations(...args),
}));

vi.mock('../../shared/log.js', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => mocks.warn(...args),
    error: vi.fn(),
  },
}));

import { installCliRegistry, lookup } from '../../core/cli/registry.js';
import { closeDb, getDb } from '../../shared/db/index.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createMessagingGroup, createMessagingGroupAgent } from '../../shared/db/messaging-groups.js';
import { createSession } from '../../shared/db/sessions.js';
import { getDestinations } from '../../core/destinations/agent-destinations.js';

import { groupsResource } from './resources/groups.js';
import { wiringsResource } from './resources/wirings.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

installCliRegistry({ resources: [groupsResource, wiringsResource] });

const hostContext = { caller: 'host' as const };

function now(): string {
  return new Date().toISOString();
}

function command(name: string) {
  const result = lookup(name);
  expect(result, `${name} must be registered`).toBeDefined();
  return result!;
}

function seedAgentAndMessagingGroup(): void {
  createAgentGroup({
    id: 'ag-wiring',
    name: 'Wiring Agent',
    folder: 'wiring-agent',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-target',
    channel_type: 'telegram',
    platform_id: 'target-chat',
    name: 'Target Chat',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
}

function seedSession(id: string, messagingGroupId: string, status: 'active' | 'closed'): void {
  createMessagingGroup({
    id: messagingGroupId,
    channel_type: 'cli',
    platform_id: messagingGroupId,
    name: messagingGroupId,
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  createSession({
    id,
    agent_group_id: 'ag-wiring',
    messaging_group_id: messagingGroupId,
    thread_id: null,
    status,
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
}

beforeEach(() => {
  fs.rmSync(testPaths.root, { recursive: true, force: true });
  fs.mkdirSync(testPaths.groups, { recursive: true });
  initMigratedTestDb();
  mocks.writeDestinations.mockReset();
  mocks.warn.mockReset();
});

afterEach(() => {
  closeDb();
  fs.rmSync(testPaths.root, { recursive: true, force: true });
});

describe('groups-create domain provisioning', () => {
  it('creates the group, default container config, and filesystem together', async () => {
    const created = (await command('groups-create').handler(
      { name: 'CLI Agent', folder: 'cli-agent' },
      hostContext,
    )) as { id: string; name: string; folder: string };

    expect(created).toMatchObject({ name: 'CLI Agent', folder: 'cli-agent' });
    expect(getDb().prepare('SELECT name, folder FROM agent_groups WHERE id = ?').get(created.id)).toEqual({
      name: 'CLI Agent',
      folder: 'cli-agent',
    });
    expect(getGroupConfig(created.id)).toMatchObject({ skills: 'all', cliScope: 'group' });
    expect(getGroupConfig(created.id)!.effort).toBeUndefined();
    expect(getGroupConfig(created.id)!.runtimeRoutes).toMatchObject({
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'gpt-test' } },
    });
    const groupDir = path.join(testPaths.groups, 'cli-agent');
    expect(fs.existsSync(instructionFilePath(groupDir, LOCAL_INSTRUCTIONS_FILE))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, LOCAL_INSTRUCTIONS_FILE))).toBe(false);
  });

  it('rejects an invalid folder before writing database or filesystem state', async () => {
    await expect(
      command('groups-create').handler({ name: 'Escape', folder: '../escape' }, hostContext),
    ).rejects.toThrow('Invalid group folder');

    expect(getDb().prepare('SELECT COUNT(*) AS count FROM agent_groups').get()).toEqual({ count: 0 });
    expect(fs.existsSync(path.join(testPaths.root, 'escape'))).toBe(false);
  });

  it('preserves and rejects a pre-existing group directory', async () => {
    const existingDir = path.join(testPaths.groups, 'owned-elsewhere');
    fs.mkdirSync(existingDir);
    fs.writeFileSync(path.join(existingDir, 'sentinel.txt'), 'keep');

    await expect(
      command('groups-create').handler({ name: 'Collision', folder: 'owned-elsewhere' }, hostContext),
    ).rejects.toThrow('group folder already exists');

    expect(fs.readFileSync(path.join(existingDir, 'sentinel.txt'), 'utf8')).toBe('keep');
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM agent_groups').get()).toEqual({ count: 0 });
  });

  it('rolls back the group row and removes only its reserved directory when companion provisioning fails', async () => {
    getDb().exec(`
      CREATE TRIGGER reject_cli_group_config
      BEFORE INSERT ON group_config_revisions
      BEGIN
        SELECT RAISE(ABORT, 'forced companion failure');
      END;
    `);
    const unrelatedDir = path.join(testPaths.groups, 'unrelated');
    fs.mkdirSync(unrelatedDir);
    fs.writeFileSync(path.join(unrelatedDir, 'sentinel.txt'), 'keep');

    await expect(
      command('groups-create').handler({ name: 'Rollback', folder: 'rollback-agent' }, hostContext),
    ).rejects.toThrow('forced companion failure');

    expect(getDb().prepare('SELECT COUNT(*) AS count FROM agent_groups').get()).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM group_config_revisions').get()).toEqual({ count: 0 });
    expect(fs.existsSync(path.join(testPaths.groups, 'rollback-agent'))).toBe(false);
    expect(fs.readFileSync(path.join(unrelatedDir, 'sentinel.txt'), 'utf8')).toBe('keep');
  });
});

describe('wirings-create lifecycle hooks', () => {
  it('commits the wiring and destination atomically, then projects every active session', async () => {
    seedAgentAndMessagingGroup();
    seedSession('sess-active-a', 'mg-session-a', 'active');
    seedSession('sess-active-b', 'mg-session-b', 'active');
    seedSession('sess-closed', 'mg-session-closed', 'closed');
    const projectionTransactionStates: boolean[] = [];
    mocks.writeDestinations.mockImplementation(() => {
      projectionTransactionStates.push(getDb().inTransaction);
    });

    const created = (await command('wirings-create').handler(
      { messaging_group_id: 'mg-target', agent_group_id: 'ag-wiring' },
      hostContext,
    )) as { id: string };

    expect(getDb().prepare('SELECT id FROM messaging_group_agents WHERE id = ?').get(created.id)).toEqual({
      id: created.id,
    });
    expect(getDestinations('ag-wiring')).toMatchObject([
      { local_name: 'target-chat', target_type: 'channel', target_id: 'mg-target' },
    ]);
    expect(mocks.writeDestinations).toHaveBeenCalledTimes(2);
    expect(mocks.writeDestinations.mock.calls.map(([session]) => (session as { id: string }).id).sort()).toEqual([
      'sess-active-a',
      'sess-active-b',
    ]);
    expect(projectionTransactionStates).toEqual([false, false]);
  });

  it('rolls the wiring back and skips projection when destination creation fails', async () => {
    seedAgentAndMessagingGroup();
    seedSession('sess-active', 'mg-session', 'active');
    getDb().exec(`
      CREATE TRIGGER reject_cli_destination
      BEFORE INSERT ON agent_destinations
      BEGIN
        SELECT RAISE(ABORT, 'forced destination failure');
      END;
    `);

    await expect(
      command('wirings-create').handler({ messaging_group_id: 'mg-target', agent_group_id: 'ag-wiring' }, hostContext),
    ).rejects.toThrow('forced destination failure');

    expect(getDb().prepare('SELECT COUNT(*) AS count FROM messaging_group_agents').get()).toEqual({ count: 0 });
    expect(getDestinations('ag-wiring')).toEqual([]);
    expect(mocks.writeDestinations).not.toHaveBeenCalled();
  });

  it('keeps the domain create helper atomic when destination creation fails', () => {
    seedAgentAndMessagingGroup();
    getDb().exec(`
      CREATE TRIGGER reject_domain_destination
      BEFORE INSERT ON agent_destinations
      BEGIN
        SELECT RAISE(ABORT, 'forced domain destination failure');
      END;
    `);

    expect(() =>
      createMessagingGroupAgent({
        id: 'mga-domain',
        messaging_group_id: 'mg-target',
        agent_group_id: 'ag-wiring',
        engage_mode: 'mention',
        engage_pattern: null,
        sender_scope: 'all',
        ignored_message_policy: 'drop',
        session_mode: 'shared',
        priority: 0,
        created_at: now(),
      }),
    ).toThrow('forced domain destination failure');

    expect(getDb().prepare('SELECT COUNT(*) AS count FROM messaging_group_agents').get()).toEqual({ count: 0 });
    expect(getDestinations('ag-wiring')).toEqual([]);
  });

  it('keeps the committed create successful when one session projection fails', async () => {
    seedAgentAndMessagingGroup();
    seedSession('sess-active-a', 'mg-session-a', 'active');
    seedSession('sess-active-b', 'mg-session-b', 'active');
    mocks.writeDestinations.mockImplementationOnce(() => {
      throw new Error('session db unavailable');
    });

    await expect(
      command('wirings-create').handler({ messaging_group_id: 'mg-target', agent_group_id: 'ag-wiring' }, hostContext),
    ).resolves.toMatchObject({ messaging_group_id: 'mg-target', agent_group_id: 'ag-wiring' });

    expect(getDb().prepare('SELECT COUNT(*) AS count FROM messaging_group_agents').get()).toEqual({ count: 1 });
    expect(getDestinations('ag-wiring')).toHaveLength(1);
    expect(mocks.writeDestinations).toHaveBeenCalledTimes(2);
    expect(mocks.warn).toHaveBeenCalledWith(
      'Failed to project destinations to session inbound.db',
      expect.objectContaining({ agentGroupId: 'ag-wiring', sessionId: 'sess-active-a' }),
    );
  });
});
