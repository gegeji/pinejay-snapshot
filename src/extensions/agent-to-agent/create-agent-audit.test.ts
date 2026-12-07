import fs from 'fs';
import Database from 'better-sqlite3';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/audit-events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/audit-events.js')>();
  return {
    ...actual,
    recordAuditEvent: vi.fn(actual.recordAuditEvent),
  };
});

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn(async () => undefined),
}));

vi.mock('../../shared/groups-host/group-init.js', () => ({
  initGroupFilesystem: vi.fn(),
}));

vi.mock('../../core/destinations/write-destinations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/destinations/write-destinations.js')>();
  return {
    ...actual,
    writeDestinations: vi.fn(actual.writeDestinations),
  };
});

import { GROUPS_DIR } from '../../shared/config.js';
import { closeDb } from '../../shared/db/connection.js';
import { createAgentGroup, getAgentGroupByFolder } from '../../shared/db/agent-groups.js';
import { getAuditEvents, recordAuditEvent } from '../../shared/db/audit-events.js';
import { createSession } from '../../shared/db/sessions.js';
import { ensureSchema } from '../../shared/db/session-db.js';
import { inboundDbPath, initSessionFolder, sessionDir } from '../../core/session/session-manager.js';
import type { Session } from '../../shared/types.js';
import { handleCreateAgent } from './create-agent.js';
import { createDestination, getDestinationByName } from '../../core/destinations/agent-destinations.js';
import { writeDestinations } from '../../core/destinations/write-destinations.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { agentToAgentHost } from './host-context.js';

agentToAgentHost.set({ sessions: createHostCapabilities().sessions, install: { groupsDir: GROUPS_DIR } });
import { createUser } from '../../core/permissions/db/users.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function openInbound(session: Session): Database.Database {
  return new Database(inboundDbPath(session.agent_group_id, session.id));
}

const parentSession: Session = {
  id: 'sess-create-agent-audit',
  agent_group_id: 'parent_agent',
  messaging_group_id: null,
  thread_id: null,
  logical_channel_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-05-08T00:00:00.000Z',
};

function seedParent(): Session {
  createAgentGroup({
    id: 'parent_agent',
    name: 'Parent',
    folder: 'parent-agent-audit-test',
    created_at: '2026-05-08T00:00:00.000Z',
  });
  createSession(parentSession);
  initSessionFolder(parentSession.agent_group_id, parentSession.id);
  return parentSession;
}

function cleanupSession(session: Session): void {
  fs.rmSync(sessionDir(session.agent_group_id, session.id), { recursive: true, force: true });
}

beforeEach(() => {
  vi.stubEnv('CODEX_MODEL', 'gpt-5.5');
  initMigratedTestDb();
  createUser({
    id: 'test:owner',
    kind: 'test',
    display_name: 'Test Owner',
    created_at: '2026-05-15T00:00:00.000Z',
  });
  grantRole({
    user_id: 'test:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: 'test:owner',
    granted_at: '2026-05-15T00:00:00.000Z',
  });
  cleanupSession(parentSession);
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupSession(parentSession);
  fs.rmSync(`${GROUPS_DIR}/parent-agent-audit-test`, { recursive: true, force: true });
  fs.rmSync(`${GROUPS_DIR}/research-scout`, { recursive: true, force: true });
  vi.restoreAllMocks();
  closeDb();
});

describe('create_agent audit', () => {
  it('audits rejected missing source groups', async () => {
    const session: Session = {
      ...parentSession,
      id: 'sess-missing-create-agent-audit',
      agent_group_id: 'missing_parent',
    };
    fs.mkdirSync(sessionDir(session.agent_group_id, session.id), { recursive: true });
    ensureSchema(inboundDbPath(session.agent_group_id, session.id), 'inbound');

    const inDb = openInbound(session);
    try {
      await handleCreateAgent({ requestId: 'req-missing', name: 'Scout', instructions: null }, session);
    } finally {
      inDb.close();
    }

    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      actor_kind: 'agent',
      actor_id: 'missing_parent',
      action: 'create_agent',
      status: 'rejected',
      target_kind: 'agent_group',
      session_id: 'sess-missing-create-agent-audit',
      agent_group_id: 'missing_parent',
      summary: expect.stringContaining('source agent group not found'),
    });

    cleanupSession(session);
  });

  it('audits rejected duplicate destination names', async () => {
    const session = seedParent();
    createDestination({
      agent_group_id: 'parent_agent',
      local_name: 'child',
      target_type: 'agent',
      target_id: 'existing_child',
      created_at: '2026-05-08T00:00:00.000Z',
    });

    const inDb = openInbound(session);
    try {
      await handleCreateAgent({ requestId: 'req-duplicate', name: 'Child', instructions: null }, session);
    } finally {
      inDb.close();
    }

    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      actor_kind: 'agent',
      actor_id: 'parent_agent',
      action: 'create_agent',
      status: 'rejected',
      target_kind: 'agent_destination',
      target_id: 'parent_agent:child',
      session_id: 'sess-create-agent-audit',
      agent_group_id: 'parent_agent',
      summary: expect.stringContaining('already have a destination'),
    });
  });

  it('audits successful agent creation with created group metadata', async () => {
    const session = seedParent();

    const inDb = openInbound(session);
    try {
      await handleCreateAgent(
        { requestId: 'req-success', name: 'Research Scout', instructions: 'Collect sources.' },
        session,
        { messageId: 'msg-create-success' },
      );
    } finally {
      inDb.close();
    }

    const events = getAuditEvents({ limit: 5 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['create_agent', 'succeeded'],
      ['create_agent', 'requested'],
    ]);
    expect(events[0]).toMatchObject({
      actor_kind: 'agent',
      actor_id: 'parent_agent',
      action: 'create_agent',
      status: 'succeeded',
      target_kind: 'agent_group',
      session_id: 'sess-create-agent-audit',
      agent_group_id: 'parent_agent',
      operation_id: 'msg-create-success',
      causation_id: 'msg-create-success',
      summary: expect.stringContaining('created'),
    });
    expect(events[0].target_id).toMatch(/^ag-/);
    expect(events[0].metadata_json).not.toContain('Collect sources.');
    expect(JSON.parse(events[0].metadata_json)).toMatchObject({
      created_agent_group_id: events[0].target_id,
      local_name: 'research-scout',
      folder: 'research-scout',
    });
  });

  it('does not leave central create_agent state when the success audit write fails', async () => {
    const session = seedParent();
    const recordAuditEventMock = vi.mocked(recordAuditEvent);
    const defaultRecordAuditEvent = recordAuditEventMock.getMockImplementation();
    if (!defaultRecordAuditEvent) throw new Error('recordAuditEvent mock missing default implementation');
    recordAuditEventMock.mockImplementationOnce(defaultRecordAuditEvent).mockImplementationOnce(() => {
      throw new Error('audit insert failed');
    });

    const inDb = openInbound(session);
    try {
      await expect(
        handleCreateAgent(
          { requestId: 'req-audit-fail', name: 'Research Scout', instructions: 'Collect sources.' },
          session,
          { messageId: 'msg-audit-fail' },
        ),
      ).rejects.toThrow('audit insert failed');
    } finally {
      inDb.close();
    }

    expect(getAgentGroupByFolder('research-scout')).toBeUndefined();
    expect(getDestinationByName('parent_agent', 'research-scout')).toBeUndefined();
    expect(fs.existsSync(`${GROUPS_DIR}/research-scout`)).toBe(false);
  });

  it('audits destination projection failure without undoing committed agent creation', async () => {
    const session = seedParent();
    vi.mocked(writeDestinations).mockImplementationOnce(() => {
      throw new Error('projection failed');
    });

    const inDb = openInbound(session);
    try {
      await handleCreateAgent(
        { requestId: 'req-projection-fail', name: 'Research Scout', instructions: 'Collect sources.' },
        session,
        { messageId: 'msg-projection-fail' },
      );
    } finally {
      inDb.close();
    }

    const group = getAgentGroupByFolder('research-scout');
    expect(group).toBeDefined();
    expect(getDestinationByName('parent_agent', 'research-scout')).toMatchObject({
      target_type: 'agent',
      target_id: group?.id,
    });

    const events = getAuditEvents({ limit: 5 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['project_agent_destinations', 'failed'],
      ['create_agent', 'succeeded'],
      ['create_agent', 'requested'],
    ]);
    expect(events[0]).toMatchObject({
      action: 'project_agent_destinations',
      status: 'failed',
      target_kind: 'agent_destination',
      target_id: 'parent_agent:research-scout',
      operation_id: 'msg-projection-fail',
      causation_id: 'msg-projection-fail',
      summary: expect.stringContaining('projection failed'),
    });
    expect(events.some((event) => event.action === 'create_agent' && event.status === 'failed')).toBe(false);
  });
});
