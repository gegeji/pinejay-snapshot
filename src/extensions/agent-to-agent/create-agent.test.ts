import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import { getAgentGroupByFolder } from '../../shared/db/agent-groups.js';
import { GROUPS_DIR } from '../../shared/config.js';
import { inboundDbPath, initSessionFolder, sessionDir } from '../../core/session/session-manager.js';
import type { Session } from '../../shared/types.js';
import { createUser } from '../../core/permissions/db/users.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { setSpawnPause } from '../../shared/db/spawn-pause.js';
import { handleCreateAgent } from './create-agent.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { agentToAgentHost } from './host-context.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

agentToAgentHost.set({ sessions: createHostCapabilities().sessions, install: { groupsDir: GROUPS_DIR } });

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn(async () => undefined),
}));
vi.mock('../../shared/groups-host/group-init.js', () => ({
  initGroupFilesystem: vi.fn(),
}));
vi.mock('../../core/destinations/write-destinations.js', () => ({
  writeDestinations: vi.fn(),
}));

const PARENT_AGENT_GROUP_ID = 'parent_agent_cr7';
const PARENT_FOLDER = 'parent-agent-cr7-test';
const SESSION_ID = 'sess-create-agent-cr7';

const parentSession: Session = {
  id: SESSION_ID,
  agent_group_id: PARENT_AGENT_GROUP_ID,
  messaging_group_id: null,
  thread_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-05-15T00:00:00.000Z',
};

function now(): string {
  return new Date().toISOString();
}

function seedParent(): void {
  createAgentGroup({
    id: PARENT_AGENT_GROUP_ID,
    name: 'Parent',
    folder: PARENT_FOLDER,
    created_at: now(),
  });
  initSessionFolder(parentSession.agent_group_id, parentSession.id);
}

function openInbound(): Database.Database {
  return new Database(inboundDbPath(parentSession.agent_group_id, parentSession.id));
}

function insertChatMessage(db: Database.Database, opts: { senderId: string | null; seq: number; id: string }): void {
  const content = JSON.stringify({
    text: 'spawn a child agent',
    sender: opts.senderId ?? undefined,
    senderId: opts.senderId ?? undefined,
  });
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, content)
     VALUES (?, ?, 'chat', ?, 'completed', ?)`,
  ).run(opts.id, opts.seq, now(), content);
}

function insertCanonicalChatMessage(
  db: Database.Database,
  opts: { userId: string | null; seq: number; id: string },
): void {
  const content = JSON.stringify({
    v: 'nanoclaw.inbound.v1',
    text: 'spawn a child agent',
    sender: { user_id: opts.userId, display_name: null, is_bot: false },
  });
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, content)
     VALUES (?, ?, 'chat', ?, 'completed', ?)`,
  ).run(opts.id, opts.seq, now(), content);
}

function cleanupArtifacts(): void {
  fs.rmSync(sessionDir(parentSession.agent_group_id, parentSession.id), { recursive: true, force: true });
  fs.rmSync(`${GROUPS_DIR}/${PARENT_FOLDER}`, { recursive: true, force: true });
  fs.rmSync(`${GROUPS_DIR}/scout`, { recursive: true, force: true });
}

beforeEach(() => {
  vi.stubEnv('CODEX_MODEL', 'gpt-5.5');
  initMigratedTestDb();
  cleanupArtifacts();
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupArtifacts();
  vi.clearAllMocks();
  closeDb();
});

describe('handleCreateAgent admin gate — canonical envelope (2026-07 review)', () => {
  it('denies a non-admin initiator whose row uses the canonical sender shape', async () => {
    seedParent();
    createUser({ id: 'telegram:bystander', kind: 'telegram', display_name: null, created_at: now() });
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      insertCanonicalChatMessage(inDb, { userId: 'telegram:bystander', seq: 2, id: 'm-canon-bystander' });
      await handleCreateAgent({ requestId: 'req-canon-bystander', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeUndefined();
  });

  it('allows an owner initiator whose row uses the canonical sender shape', async () => {
    seedParent();
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      insertCanonicalChatMessage(inDb, { userId: 'telegram:owner', seq: 2, id: 'm-canon-owner' });
      await handleCreateAgent({ requestId: 'req-canon-owner', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeDefined();
  });
});

describe('handleCreateAgent admin gate (CR-7)', () => {
  it('denies a non-admin initiator (no role rows)', async () => {
    seedParent();
    createUser({ id: 'telegram:bystander', kind: 'telegram', display_name: null, created_at: now() });

    const inDb = openInbound();
    try {
      insertChatMessage(inDb, { senderId: 'telegram:bystander', seq: 2, id: 'm-bystander' });

      await handleCreateAgent({ requestId: 'req-bystander', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeUndefined();
  });

  it('denies a scoped admin (admin only over the parent group, not globally)', async () => {
    seedParent();
    createUser({ id: 'telegram:scoped', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:scoped',
      role: 'admin',
      agent_group_id: PARENT_AGENT_GROUP_ID,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      insertChatMessage(inDb, { senderId: 'telegram:scoped', seq: 2, id: 'm-scoped' });

      await handleCreateAgent({ requestId: 'req-scoped', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeUndefined();
  });

  it('allows a global admin to spawn', async () => {
    seedParent();
    createUser({ id: 'telegram:ga', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:ga',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      insertChatMessage(inDb, { senderId: 'telegram:ga', seq: 2, id: 'm-ga' });

      await handleCreateAgent({ requestId: 'req-ga', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeDefined();
  });

  it('allows the owner to spawn', async () => {
    seedParent();
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      insertChatMessage(inDb, { senderId: 'telegram:owner', seq: 2, id: 'm-owner' });

      await handleCreateAgent({ requestId: 'req-owner', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeDefined();
  });

  it('cron-driven (no chat history): falls back to global owner and allows', async () => {
    seedParent();
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      await handleCreateAgent({ requestId: 'req-cron', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeDefined();
  });

  it('denies when no initiator can be resolved (no chat history, no owner)', async () => {
    seedParent();

    ensureSchema(inboundDbPath(parentSession.agent_group_id, parentSession.id), 'inbound');

    const inDb = openInbound();
    try {
      await handleCreateAgent({ requestId: 'req-orphan', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeUndefined();
  });

  it('denies while the global spawn pause is active, then allows once it lifts', async () => {
    seedParent();
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({ user_id: 'telegram:owner', role: 'owner', agent_group_id: null, granted_by: null, granted_at: now() });

    let inDb = openInbound();
    try {
      insertChatMessage(inDb, { senderId: 'telegram:owner', seq: 2, id: 'm-owner-paused' });
      setSpawnPause(true, { actorKind: 'host', actorId: 'operator1', reason: 'incident', now: now() });
      await handleCreateAgent({ requestId: 'req-paused', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }
    expect(getAgentGroupByFolder('scout')).toBeUndefined();

    setSpawnPause(false, { actorKind: 'host', actorId: 'operator1', now: now() });
    inDb = openInbound();
    try {
      await handleCreateAgent({ requestId: 'req-resumed', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }
    expect(getAgentGroupByFolder('scout')).toBeDefined();
  });

  it('skips the host-synthesized "system" sender and finds the real user upstream', async () => {
    seedParent();
    createUser({ id: 'telegram:owner', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:owner',
      role: 'owner',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    const inDb = openInbound();
    try {
      insertChatMessage(inDb, { senderId: 'telegram:owner', seq: 2, id: 'm-real' });
      insertChatMessage(inDb, { senderId: 'system', seq: 4, id: 'm-system-notice' });

      await handleCreateAgent({ requestId: 'req-mixed', name: 'Scout', instructions: null }, parentSession);
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('scout')).toBeDefined();
  });
});
