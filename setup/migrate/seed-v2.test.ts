import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Database from 'better-sqlite3';

const TEST_DIR = path.join(os.tmpdir(), 'nanoclaw-test-migrate-seed');
const GROUPS_DIR = path.join(TEST_DIR, 'groups');

vi.mock('../../src/shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/shared/config.js')>('../../src/shared/config.js');
  return { ...actual, GROUPS_DIR };
});

const { runSeed } = await import('./seed-v2.js');

interface V1GroupFixture {
  jid: string;
  name: string;
  folder: string;
  trigger_pattern: string;
  added_at: string;
  container_config: unknown | null;
  requires_trigger: number;
  is_main: boolean;
  inferred_channel_type: string;
  inferred_is_group: number;
}

function v1Group(over: Partial<V1GroupFixture> = {}): V1GroupFixture {
  return {
    jid: 'tg:-1001',
    name: 'Ops',
    folder: 'ops',
    trigger_pattern: '',
    added_at: '2026-01-01T00:00:00.000Z',
    container_config: null,
    requires_trigger: 1,
    is_main: false,
    inferred_channel_type: 'telegram',
    inferred_is_group: 1,
    ...over,
  };
}

interface Fixture {
  groups?: V1GroupFixture[];
  owner?: unknown;
  env?: Record<string, string>;
  allowlist?: unknown;
}

let v1Root: string;
let dbPath: string;

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(GROUPS_DIR, { recursive: true });
  v1Root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-seed-v1-'));
  dbPath = path.join(v1Root, 'v2-out', 'v2.db');
});

afterEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.rmSync(v1Root, { recursive: true, force: true });
});

function writeV1Data(fixture: Fixture): void {
  const dir = path.join(v1Root, '.nanoclaw-migrations', 'v1-data');
  fs.mkdirSync(dir, { recursive: true });
  const write = (name: string, data: unknown) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(data, null, 2) + '\n');
  write('registered-groups.json', fixture.groups ?? [v1Group()]);
  write('owner.json', fixture.owner ?? { userId: null, source: 'none', confidence: 'none' });
  write('env.json', fixture.env ?? {});
  write('sender-allowlist.json', fixture.allowlist ?? {});
}

function openSeeded(): Database.Database {
  return new Database(dbPath, { readonly: true });
}

function rows<T = Record<string, unknown>>(sql: string): T[] {
  const db = openSeeded();
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

describe('runSeed input validation', () => {
  it('refuses to run before the extract step has produced v1-data', () => {
    expect(() => runSeed({ v1Root, v2DbPath: dbPath })).toThrow(/run the extract step first/);
  });

  it('fails loudly when a required channel adapter is not installed', () => {
    writeV1Data({
      groups: [v1Group({ jid: '15551234567@s.whatsapp.net', inferred_channel_type: 'whatsapp' })],
    });
    expect(() => runSeed({ v1Root, v2DbPath: dbPath })).toThrow(/Channel adapters not installed: whatsapp/);
  });

  it('names the install path in the missing-adapter error', () => {
    writeV1Data({
      groups: [v1Group({ jid: '15551234567@s.whatsapp.net', inferred_channel_type: 'whatsapp' })],
    });
    expect(() => runSeed({ v1Root, v2DbPath: dbPath })).toThrow(/\/add-<name>/);
  });

  it('warns and writes nothing for a JID it could not classify', () => {
    writeV1Data({ groups: [v1Group({ jid: 'weird', inferred_channel_type: 'unknown' })] });
    const stats = runSeed({ v1Root, v2DbPath: dbPath });
    expect(stats.warnings.join('\n')).toContain("inferred_channel_type='unknown'");
    expect(stats.messagingGroups.inserted).toBe(0);
    expect(stats.wirings.inserted).toBe(0);
    expect(rows('SELECT * FROM messaging_groups')).toHaveLength(0);
  });

  it('seeds the telegram group and skips a v1 Slack group with a warning instead of aborting', () => {
    writeV1Data({
      groups: [v1Group(), v1Group({ jid: 'slack:C0123', folder: 'team', inferred_channel_type: 'unknown' })],
    });
    const stats = runSeed({ v1Root, v2DbPath: dbPath });

    const warnings = stats.warnings.join('\n');
    expect(warnings).toContain("Skipped group 'team': JID 'slack:C0123'");
    expect(warnings).not.toContain('/add-slack');
    expect(rows('SELECT channel_type, platform_id FROM messaging_groups')).toEqual([
      { channel_type: 'telegram', platform_id: 'tg:-1001' },
    ]);
    expect(stats.wirings.inserted).toBe(1);
  });

  it('reports the plan without writing rows in dry-run mode', () => {
    writeV1Data({ groups: [v1Group()], owner: { userId: 'telegram:1' } });
    const stats = runSeed({ v1Root, v2DbPath: dbPath, dryRun: true });
    expect(stats.warnings.join('\n')).toContain('DRY RUN');
    expect(stats.agentGroups.inserted).toBe(0);
    expect(rows('SELECT * FROM agent_groups')).toHaveLength(0);
    expect(rows('SELECT * FROM users')).toHaveLength(0);
  });
});

describe('runSeed entity mapping', () => {
  it('creates one agent group per v1 folder and one messaging group per JID', () => {
    writeV1Data({
      groups: [
        v1Group({ jid: 'tg:-1001', folder: 'ops', name: 'Ops' }),
        v1Group({ jid: 'tg:-1002', folder: 'ops', name: 'Ops Secondary' }),
        v1Group({ jid: 'tg:-1003', folder: 'lab', name: 'Lab' }),
      ],
    });

    const stats = runSeed({ v1Root, v2DbPath: dbPath });

    expect(stats.agentGroups.inserted).toBe(2);
    expect(stats.messagingGroups.inserted).toBe(3);
    expect(stats.wirings.inserted).toBe(3);
    const folders = rows<{ folder: string }>('SELECT folder FROM agent_groups ORDER BY folder').map((r) => r.folder);
    expect(folders).toEqual(['lab', 'ops']);
    const wired = rows<{ platform_id: string; folder: string }>(
      `SELECT mg.platform_id AS platform_id, ag.folder AS folder
         FROM messaging_group_agents mga
         JOIN messaging_groups mg ON mg.id = mga.messaging_group_id
         JOIN agent_groups ag ON ag.id = mga.agent_group_id
        ORDER BY mg.platform_id`,
    );
    expect(wired).toEqual([
      { platform_id: 'tg:-1001', folder: 'ops' },
      { platform_id: 'tg:-1002', folder: 'ops' },
      { platform_id: 'tg:-1003', folder: 'lab' },
    ]);
  });

  it('carries channel_type, platform_id and is_group onto the messaging group with a strict unknown-sender policy', () => {
    writeV1Data({ groups: [v1Group({ jid: 'tg:12345', name: 'Owner DM', inferred_is_group: 0 })] });
    runSeed({ v1Root, v2DbPath: dbPath });

    expect(
      rows('SELECT channel_type, platform_id, name, is_group, unknown_sender_policy FROM messaging_groups'),
    ).toEqual([
      {
        channel_type: 'telegram',
        platform_id: 'tg:12345',
        name: 'Owner DM',
        is_group: 0,
        unknown_sender_policy: 'strict',
      },
    ]);
  });

  it('translates a v1 trigger pattern into pattern engage mode', () => {
    writeV1Data({ groups: [v1Group({ trigger_pattern: '^!ops' })] });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT engage_mode, engage_pattern FROM messaging_group_agents')).toEqual([
      { engage_mode: 'pattern', engage_pattern: '^!ops' },
    ]);
  });

  it('translates requires_trigger=0 into the always-engage sentinel pattern', () => {
    writeV1Data({ groups: [v1Group({ requires_trigger: 0 })] });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT engage_mode, engage_pattern FROM messaging_group_agents')).toEqual([
      { engage_mode: 'pattern', engage_pattern: '.' },
    ]);
  });

  it('translates a trigger-required row with no pattern into mention mode', () => {
    writeV1Data({ groups: [v1Group({ requires_trigger: 1, trigger_pattern: '' })] });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT engage_mode, engage_pattern FROM messaging_group_agents')).toEqual([
      { engage_mode: 'mention', engage_pattern: null },
    ]);
  });

  it('prefers an explicit pattern over requires_trigger=0', () => {
    writeV1Data({ groups: [v1Group({ requires_trigger: 0, trigger_pattern: '^!ops' })] });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT engage_mode, engage_pattern FROM messaging_group_agents')).toEqual([
      { engage_mode: 'pattern', engage_pattern: '^!ops' },
    ]);
  });

  it('gives the wiring the conservative v1-equivalent scope and session defaults', () => {
    writeV1Data({ groups: [v1Group()] });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(
      rows('SELECT sender_scope, ignored_message_policy, session_mode, priority FROM messaging_group_agents'),
    ).toEqual([{ sender_scope: 'all', ignored_message_policy: 'drop', session_mode: 'shared', priority: 0 }]);
  });
});

describe('runSeed owner handling', () => {
  it('creates the owner user, the global owner role and a membership in every agent group', () => {
    writeV1Data({
      groups: [
        v1Group({ jid: 'tg:12345', folder: 'ops', inferred_is_group: 0 }),
        v1Group({ jid: 'tg:-1003', folder: 'lab' }),
      ],
      owner: { userId: 'telegram:12345', source: '.env OWNER_JID', confidence: 'high' },
    });

    const stats = runSeed({ v1Root, v2DbPath: dbPath });

    expect(rows('SELECT id, kind FROM users')).toEqual([{ id: 'telegram:12345', kind: 'telegram' }]);
    expect(rows('SELECT user_id, role, agent_group_id FROM user_roles')).toEqual([
      { user_id: 'telegram:12345', role: 'owner', agent_group_id: null },
    ]);
    expect(rows('SELECT COUNT(*) AS c FROM agent_group_members')).toEqual([{ c: 2 }]);
    expect(stats.members.inserted).toBe(2);
  });

  it('accepts the older owner.json shape that used user_id', () => {
    writeV1Data({
      groups: [v1Group({ jid: 'tg:12345', inferred_is_group: 0 })],
      owner: { user_id: 'telegram:12345', source: 'legacy', confidence: 'high' },
    });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT user_id FROM user_roles')).toEqual([{ user_id: 'telegram:12345' }]);
  });

  it('caches the owner DM against the non-group messaging group on their channel', () => {
    writeV1Data({
      groups: [
        v1Group({ jid: 'tg:-1001', folder: 'ops' }),
        v1Group({ jid: 'tg:12345', folder: 'dm', name: 'Owner DM', inferred_is_group: 0 }),
      ],
      owner: { userId: 'telegram:12345' },
    });

    const stats = runSeed({ v1Root, v2DbPath: dbPath });

    const dm = rows<{ channel_type: string; platform_id: string }>(
      `SELECT ud.channel_type AS channel_type, mg.platform_id AS platform_id
         FROM user_dms ud JOIN messaging_groups mg ON mg.id = ud.messaging_group_id`,
    );
    expect(dm).toEqual([{ channel_type: 'telegram', platform_id: 'tg:12345' }]);
    expect(stats.userDms.inserted).toBe(1);
  });

  it('picks the DM whose v1 JID is the owner over any other DM on the same channel', () => {
    writeV1Data({
      groups: [
        v1Group({ jid: 'tg:999', folder: 'other-dm', name: 'Someone else', inferred_is_group: 0 }),
        v1Group({ jid: 'tg:12345', folder: 'dm', name: 'Owner DM', inferred_is_group: 0 }),
      ],
      owner: { userId: 'telegram:12345' },
    });

    runSeed({ v1Root, v2DbPath: dbPath });

    const dm = rows<{ platform_id: string }>(
      `SELECT mg.platform_id AS platform_id
         FROM user_dms ud JOIN messaging_groups mg ON mg.id = ud.messaging_group_id`,
    );
    expect(dm).toEqual([{ platform_id: 'tg:12345' }]);
  });

  it('warns instead of guessing when the owner has no DM messaging group', () => {
    writeV1Data({
      groups: [v1Group({ jid: 'tg:-1001', inferred_is_group: 1 })],
      owner: { userId: 'telegram:12345' },
    });
    const stats = runSeed({ v1Root, v2DbPath: dbPath });
    expect(stats.userDms.inserted).toBe(0);
    expect(stats.warnings.join('\n')).toContain('Could not resolve DM channel for owner telegram:12345');
    expect(rows('SELECT * FROM user_dms')).toHaveLength(0);
  });

  it('warns and seeds no owner rows when inference produced no user_id', () => {
    writeV1Data({ groups: [v1Group()] });
    const stats = runSeed({ v1Root, v2DbPath: dbPath });
    expect(stats.warnings.join('\n')).toContain('No owner resolved');
    expect(rows('SELECT * FROM users')).toHaveLength(0);
    expect(rows('SELECT * FROM user_roles')).toHaveLength(0);
  });
});

describe('runSeed allowlist translation', () => {
  it('turns explicit allowlist senders into canonical users and members of the wired agent group', () => {
    writeV1Data({
      groups: [v1Group({ jid: 'tg:-1001', folder: 'ops' })],
      allowlist: { chats: { 'tg:-1001': { allow: ['tg:777', '15551234567@s.whatsapp.net'] } } },
    });

    runSeed({ v1Root, v2DbPath: dbPath });

    const ids = rows<{ id: string }>('SELECT id FROM users ORDER BY id').map((r) => r.id);
    expect(ids).toEqual(['phone:+15551234567', 'telegram:777']);
    const members = rows<{ user_id: string; folder: string }>(
      `SELECT m.user_id AS user_id, ag.folder AS folder
         FROM agent_group_members m JOIN agent_groups ag ON ag.id = m.agent_group_id
        ORDER BY m.user_id`,
    );
    expect(members).toEqual([
      { user_id: 'phone:+15551234567', folder: 'ops' },
      { user_id: 'telegram:777', folder: 'ops' },
    ]);
  });

  it('adds no members for a wildcard allowlist chat', () => {
    writeV1Data({
      groups: [v1Group()],
      allowlist: { chats: { 'tg:-1001': { allow: '*' } } },
    });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT * FROM agent_group_members')).toHaveLength(0);
  });

  it('ignores allowlist chats whose JID was never registered in v1', () => {
    writeV1Data({
      groups: [v1Group({ jid: 'tg:-1001' })],
      allowlist: { chats: { 'tg:-9999': { allow: ['tg:777'] } } },
    });
    runSeed({ v1Root, v2DbPath: dbPath });
    expect(rows('SELECT * FROM users')).toHaveLength(0);
    expect(rows('SELECT * FROM agent_group_members')).toHaveLength(0);
  });
});

function groupConfigs(): Array<{ config: Record<string, unknown> }> {
  return rows<{ config_json: string }>(
    `SELECT r.config_json FROM group_config_heads h
       JOIN group_config_revisions r ON r.id = h.current_revision_id
       JOIN agent_groups g ON g.id = h.agent_group_id
      WHERE g.folder = 'ops'`,
  ).map((row) => ({ config: JSON.parse(row.config_json) as Record<string, unknown> }));
}

describe('runSeed container config translation', () => {
  it('writes no configuration and no container.json for a group with no v1 config', () => {
    writeV1Data({ groups: [v1Group({ folder: 'ops' })] });
    const stats = runSeed({ v1Root, v2DbPath: dbPath });

    expect(fs.existsSync(path.join(GROUPS_DIR, 'ops', 'container.json'))).toBe(false);
    expect(groupConfigs()).toEqual([]);
    expect(stats.containerConfigs.written).toBe(0);
  });

  it('derives containerPath and a read-only default for v1 additional mounts', () => {
    writeV1Data({
      groups: [
        v1Group({
          folder: 'ops',
          container_config: {
            additionalMounts: [
              { hostPath: '/Users/someone/notes' },
              { hostPath: '/tmp/rw', containerPath: '/workspace/rw', readonly: false },
            ],
            timeout: 600,
          },
        }),
      ],
    });

    const stats = runSeed({ v1Root, v2DbPath: dbPath });

    expect(groupConfigs().map(({ config }) => config.additionalMounts)).toEqual([
      [
        { hostPath: '/Users/someone/notes', containerPath: '/workspace/extra/notes', readonly: true },
        { hostPath: '/tmp/rw', containerPath: '/workspace/rw', readonly: false },
      ],
    ]);
    expect(stats.containerConfigs.written).toBe(1);
  });
});

describe('runSeed re-runs', () => {
  it('is idempotent — a second run inserts nothing and duplicates no rows', () => {
    writeV1Data({
      groups: [
        v1Group({ jid: 'tg:-1001', folder: 'ops' }),
        v1Group({ jid: 'tg:12345', folder: 'dm', inferred_is_group: 0 }),
      ],
      owner: { userId: 'telegram:12345' },
      allowlist: { chats: { 'tg:-1001': { allow: ['tg:777'] } } },
    });

    runSeed({ v1Root, v2DbPath: dbPath });
    const before = {
      agentGroups: rows('SELECT * FROM agent_groups').length,
      messagingGroups: rows('SELECT * FROM messaging_groups').length,
      wirings: rows('SELECT * FROM messaging_group_agents').length,
      users: rows('SELECT * FROM users').length,
      roles: rows('SELECT * FROM user_roles').length,
      members: rows('SELECT * FROM agent_group_members').length,
      dms: rows('SELECT * FROM user_dms').length,
    };

    const second = runSeed({ v1Root, v2DbPath: dbPath });

    expect(second.agentGroups).toEqual({ inserted: 0, skipped: 2 });
    expect(second.messagingGroups).toEqual({ inserted: 0, skipped: 2 });
    expect(second.wirings).toEqual({ inserted: 0, skipped: 2 });
    expect(second.roles).toEqual({ inserted: 0, skipped: 1 });
    expect({
      agentGroups: rows('SELECT * FROM agent_groups').length,
      messagingGroups: rows('SELECT * FROM messaging_groups').length,
      wirings: rows('SELECT * FROM messaging_group_agents').length,
      users: rows('SELECT * FROM users').length,
      roles: rows('SELECT * FROM user_roles').length,
      members: rows('SELECT * FROM agent_group_members').length,
      dms: rows('SELECT * FROM user_dms').length,
    }).toEqual(before);
  });

  it('keeps an existing group configuration on re-run instead of re-translating v1 over it', () => {
    writeV1Data({
      groups: [v1Group({ folder: 'ops', container_config: { additionalMounts: [{ hostPath: '/tmp/a' }] } })],
    });
    runSeed({ v1Root, v2DbPath: dbPath });
    const second = runSeed({ v1Root, v2DbPath: dbPath });

    expect(rows('SELECT id FROM group_config_revisions')).toHaveLength(1);
    expect(second.containerConfigs.written).toBe(0);
  });
});
