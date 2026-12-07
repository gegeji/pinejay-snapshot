import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import { saveGroupConfig } from '../../shared/groups-host/group-config-save.js';

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn(async () => undefined),
  buildAgentGroupImage: vi.fn(async () => undefined),
  killContainer: vi.fn(),
}));

vi.mock('../session/session-manager.js', () => ({
  writeSessionMessage: vi.fn(),
  writeOutboundDirect: vi.fn(),
}));

vi.mock('../../shared/groups-host/group-config-save.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/groups-host/group-config-save.js')>(
    '../../shared/groups-host/group-config-save.js',
  );
  return { ...actual, saveGroupConfig: vi.fn(actual.saveGroupConfig) };
});

import { setDeliveryAdapter } from '../delivery/delivery.js';
import { writeOutboundDirect } from '../session/session-manager.js';
import { buildAgentGroupImage, killContainer } from '../container/container-runner.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createPendingApproval,
  createSession,
  getAuditEvents,
  getPendingApproval,
} from '../../shared/db/index.js';
import { createUser } from '../permissions/db/users.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import type { Session } from '../../shared/types.js';
import { handleInstallPackages } from '../../extensions/self-mod/request.js';
import { applyAddMcpServer, applyInstallPackages } from '../../extensions/self-mod/apply.js';
import { handleApprovalsResponse } from './response-handler.js';
import { publishApprovalActions, requestApproval, resetApprovalActionsForTest } from './primitive.js';
import type { ApprovalHandler } from '../../shared/contracts/approval-handler.js';
import type { ResponsePayload } from '../../shared/contracts/response-handler.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function publishTestApprovalActions(
  entries: { action: string; handle: ApprovalHandler; handledValues?: readonly string[] }[],
): void {
  resetApprovalActionsForTest();
  publishApprovalActions({
    handlers: new Map(entries.map((entry) => [entry.action, entry.handle])),
    handledValues: new Map(entries.map((entry) => [entry.action, new Set(entry.handledValues ?? ['approve'])])),
  });
}

function now(): string {
  return new Date().toISOString();
}

function seedAgentGroup(id = 'ag-audit', folder = 'agent-audit'): void {
  createAgentGroup({
    id,
    name: 'Audit Agent',
    folder,
    created_at: now(),
  });
  seedGroupConfig(id, { skills: 'all' });
}

function seedMessagingGroup(id = 'mg-audit', channelType = 'telegram', platformId = 'chat-audit'): void {
  createMessagingGroup({
    id,
    channel_type: channelType,
    platform_id: platformId,
    name: 'Audit Chat',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
}

function seedSession(overrides: Partial<Session> = {}): Session {
  const session: Session = {
    id: 'sess-audit',
    agent_group_id: 'ag-audit',
    messaging_group_id: 'mg-audit',
    thread_id: null,
    logical_channel_id: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
    ...overrides,
  };
  createSession(session);
  return session;
}

function seedPendingApproval(overrides: Partial<Parameters<typeof createPendingApproval>[0]> = {}): void {
  createPendingApproval({
    approval_id: 'appr-audit',
    session_id: 'sess-audit',
    request_id: 'appr-audit',
    action: 'audit_action',
    payload: '{}',
    created_at: now(),
    title: 'Audit approval',
    options_json: '[]',
    ...overrides,
  });
}

function responsePayload(overrides: Partial<ResponsePayload> = {}): ResponsePayload {
  return {
    questionId: 'appr-audit',
    value: 'approve',
    userId: 'telegram:admin',
    channelType: 'telegram',
    platformId: 'admin-chat',
    threadId: null,
    ...overrides,
  };
}

function authorizeApprover(role: 'admin' | 'owner' = 'admin', agentGroupId: string | null = 'ag-audit'): void {
  createUser({ id: 'telegram:admin', kind: 'telegram', display_name: 'Admin', created_at: now() });
  grantRole({ user_id: 'telegram:admin', role, agent_group_id: agentGroupId, granted_by: null, granted_at: now() });
}

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

describe('approval audit', () => {
  it('audits approval requests with trusted session and picked approver context', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    seedMessagingGroup('mg-admin', 'telegram', 'admin-chat');
    createUser({ id: 'telegram:admin', kind: 'telegram', display_name: 'Admin', created_at: now() });
    grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: 'ag-audit',
      granted_by: null,
      granted_at: now(),
    });
    upsertUserDm({
      user_id: 'telegram:admin',
      channel_type: 'telegram',
      messaging_group_id: 'mg-admin',
      resolved_at: now(),
    });
    setDeliveryAdapter({
      async deliver() {
        return 'platform-msg-1';
      },
    });

    await requestApproval({
      session,
      agentName: 'Audit Agent',
      action: 'dangerous_action',
      payload: { session_id: 'untrusted-session', userId: 'untrusted-user' },
      title: 'Dangerous action',
      question: 'Approve dangerous action?',
    });

    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      actor_kind: 'agent',
      actor_id: 'ag-audit',
      action: 'request_approval',
      status: 'requested',
      target_kind: 'approval',
      session_id: 'sess-audit',
      agent_group_id: 'ag-audit',
      messaging_group_id: 'mg-audit',
      user_id: 'telegram:admin',
    });
    expect(event.operation_id).toMatch(/^appr-/);
    expect(event.causation_id).toBe(event.operation_id);
    expect(JSON.parse(event.metadata_json)).toMatchObject({
      action: 'dangerous_action',
      approver: 'telegram:admin',
      approverMessagingGroupId: 'mg-admin',
    });
  });

  it('delivers an origin approval into the requesting topic while retaining admin authorization', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession({ thread_id: 'telegram:chat-audit:77' });
    createUser({ id: 'telegram:admin', kind: 'telegram', display_name: 'Admin', created_at: now() });
    grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: 'ag-audit',
      granted_by: null,
      granted_at: now(),
    });
    const deliveries: unknown[][] = [];
    setDeliveryAdapter({
      async deliver(...args: unknown[]) {
        deliveries.push(args);
        return 'platform-msg-origin';
      },
    });

    await requestApproval({
      session,
      agentName: 'Audit Agent',
      action: 'origin_action',
      payload: {},
      title: 'Origin action',
      question: 'Approve here?',
      delivery: 'origin',
    });

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.slice(0, 3)).toEqual(['telegram', 'chat-audit', 'telegram:chat-audit:77']);
    const payload = JSON.parse(deliveries[0]?.[4] as string) as {
      questionId: string;
      options: Array<{ value: string }>;
    };
    expect(payload.questionId).toMatch(/^appr-[A-Za-z0-9_-]{11}$/);
    for (const option of payload.options) {
      const callbackData = `chat:${JSON.stringify({
        a: `ncq:${payload.questionId}:${option.value}`,
        v: option.value,
      })}`;
      expect(Buffer.byteLength(callbackData, 'utf8')).toBeLessThanOrEqual(64);
    }
    const [event] = getAuditEvents({ limit: 1 });
    expect(event.status).toBe('requested');
    expect(event.messaging_group_id).toBe('mg-audit');
    expect(event.user_id).toBeNull();
  });

  it('queues the card and keeps the approval row when delivery fails transiently', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    seedMessagingGroup('mg-admin', 'telegram', 'admin-chat');
    createUser({ id: 'telegram:admin', kind: 'telegram', display_name: 'Admin', created_at: now() });
    grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: 'ag-audit',
      granted_by: null,
      granted_at: now(),
    });
    upsertUserDm({
      user_id: 'telegram:admin',
      channel_type: 'telegram',
      messaging_group_id: 'mg-admin',
      resolved_at: now(),
    });
    setDeliveryAdapter({
      async deliver() {
        throw new Error('channel unavailable');
      },
    });

    await requestApproval({
      session,
      agentName: 'Audit Agent',
      action: 'dangerous_action',
      payload: {},
      title: 'Dangerous action',
      question: 'Approve dangerous action?',
    });

    const events = getAuditEvents({ limit: 10 });
    expect(events.map((event) => event.status)).toEqual(['partial']);
    expect(events[0]).toMatchObject({
      actor_kind: 'system',
      actor_id: 'approvals',
      action: 'request_approval',
      target_kind: 'approval',
      session_id: 'sess-audit',
      agent_group_id: 'ag-audit',
      user_id: 'telegram:admin',
    });
    expect(events[0].summary).toContain('channel unavailable');
    expect(events[0].summary).toContain('queued for durable retry');
    expect(getPendingApproval(events[0].target_id!)).toBeDefined();
    expect(vi.mocked(writeOutboundDirect)).toHaveBeenCalledTimes(1);
  });

  it('still drops the approval row when the failure is deterministic', async () => {
    vi.mocked(writeOutboundDirect).mockClear();
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    seedMessagingGroup('mg-admin', 'telegram', 'admin-chat');
    createUser({ id: 'telegram:admin', kind: 'telegram', display_name: 'Admin', created_at: now() });
    grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: 'ag-audit',
      granted_by: null,
      granted_at: now(),
    });
    upsertUserDm({
      user_id: 'telegram:admin',
      channel_type: 'telegram',
      messaging_group_id: 'mg-admin',
      resolved_at: now(),
    });
    setDeliveryAdapter({
      async deliver() {
        throw new Error('Callback payload too large for Telegram (max 64 bytes)');
      },
    });

    await requestApproval({
      session,
      agentName: 'Audit Agent',
      action: 'dangerous_action',
      payload: {},
      title: 'Dangerous action',
      question: 'Approve dangerous action?',
    });

    const events = getAuditEvents({ limit: 10 });
    expect(events.map((event) => event.status)).toEqual(['failed']);
    expect(getPendingApproval(events[0].target_id!)).toBeUndefined();
    expect(vi.mocked(writeOutboundDirect)).not.toHaveBeenCalled();
  });

  it('audits rejected approval responses before deleting the pending row', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    seedSession();
    authorizeApprover();
    seedPendingApproval();

    await expect(handleApprovalsResponse(responsePayload({ value: 'reject' }))).resolves.toBe('acknowledge');

    expect(getPendingApproval('appr-audit')).toBeUndefined();
    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      actor_kind: 'user',
      actor_id: 'telegram:admin',
      action: 'approval_response',
      status: 'rejected',
      target_kind: 'approval',
      target_id: 'appr-audit',
      operation_id: 'appr-audit',
      causation_id: 'appr-audit',
      session_id: 'sess-audit',
      agent_group_id: 'ag-audit',
      messaging_group_id: 'mg-audit',
      user_id: 'telegram:admin',
    });
  });

  it('audits approved responses that have no registered handler as failed', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    seedSession();
    authorizeApprover();
    seedPendingApproval({ action: 'missing_handler_action' });

    await expect(handleApprovalsResponse(responsePayload())).resolves.toBe('acknowledge');

    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      action: 'approval_response',
      status: 'failed',
      target_id: 'appr-audit',
      summary: 'Approval was approved, but no handler is registered.',
    });
  });

  it('audits malformed approval payload and cleans up the pending row', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    seedSession();
    authorizeApprover();
    publishTestApprovalActions([{ action: 'malformed_payload_action', handle: async () => undefined }]);
    seedPendingApproval({ action: 'malformed_payload_action', payload: '{not-json' });

    await expect(handleApprovalsResponse(responsePayload())).resolves.toBe('acknowledge');

    expect(getPendingApproval('appr-audit')).toBeUndefined();
    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      action: 'approval_response',
      status: 'failed',
      target_id: 'appr-audit',
      summary: expect.stringContaining('Approval payload could not be parsed'),
    });
  });

  it('audits approval handler failures before cleaning up the pending row', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    seedSession();
    authorizeApprover();
    publishTestApprovalActions([
      {
        action: 'throwing_audit_action',
        handle: async () => {
          throw new Error('handler exploded');
        },
      },
    ]);
    seedPendingApproval({ action: 'throwing_audit_action', payload: '{}' });

    await expect(handleApprovalsResponse(responsePayload())).resolves.toBe('acknowledge');

    expect(getPendingApproval('appr-audit')).toBeUndefined();
    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      action: 'approval_response',
      status: 'failed',
      target_id: 'appr-audit',
      summary: expect.stringContaining('handler exploded'),
      operation_id: 'appr-audit',
      causation_id: 'appr-audit',
    });
  });

  it('audits approval cleanup when the pending row has no session id', async () => {
    authorizeApprover('owner', null);
    seedPendingApproval({ session_id: null });

    await expect(handleApprovalsResponse(responsePayload())).resolves.toBe('acknowledge');

    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      action: 'approval_response',
      status: 'failed',
      target_kind: 'approval',
      target_id: 'appr-audit',
      operation_id: 'appr-audit',
      causation_id: 'appr-audit',
      summary: 'Approval response could not be applied because pending row has no session_id.',
    });
  });

  it('audits an unauthorized approval click as rejected without applying or deleting it', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    seedSession();
    seedPendingApproval();

    await expect(handleApprovalsResponse(responsePayload({ value: 'reject' }))).resolves.toBe('claimed-without-ack');

    expect(getPendingApproval('appr-audit')).toBeDefined();
    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      actor_kind: 'user',
      actor_id: 'telegram:admin',
      action: 'approval_response',
      status: 'rejected',
      target_kind: 'approval',
      target_id: 'appr-audit',
      operation_id: 'appr-audit',
      causation_id: 'appr-audit',
    });
    expect(event.summary).toContain('Unauthorized');
    expect(JSON.parse(event.metadata_json)).toMatchObject({ unauthorized: true, selectedOption: 'reject' });
  });
});

describe('self-mod audit', () => {
  it('audits install_packages validation rejection when the agent group is missing', async () => {
    const session: Session = {
      id: 'sess-missing-group',
      agent_group_id: 'missing-group',
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    };

    await handleInstallPackages({ apt: ['ripgrep'] }, session);

    const [event] = getAuditEvents({ limit: 1 });
    expect(event).toMatchObject({
      actor_kind: 'agent',
      actor_id: 'missing-group',
      action: 'install_packages',
      status: 'failed',
      target_kind: 'self_mod_request',
      session_id: 'sess-missing-group',
      agent_group_id: 'missing-group',
      summary: 'agent group not found',
    });
  });

  it('audits install_packages config mutation and rebuild success', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();

    await applyInstallPackages({
      session,
      payload: { apt: ['ripgrep'], npm: ['tsx'] },
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    const events = getAuditEvents({ limit: 4 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['restart_agent_container', 'succeeded'],
      ['rebuild_agent_image', 'succeeded'],
      ['apply_install_packages', 'succeeded'],
      ['apply_install_packages', 'requested'],
    ]);
    expect(events[2]).toMatchObject({
      actor_kind: 'user',
      actor_id: 'telegram:admin',
      target_kind: 'config',
      target_id: 'ag-audit',
      session_id: 'sess-audit',
      agent_group_id: 'ag-audit',
    });
  });

  it('audits install_packages config mutation failure before rethrowing', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    vi.mocked(saveGroupConfig).mockImplementationOnce(() => {
      throw new Error('config unavailable');
    });

    await expect(
      applyInstallPackages({
        session,
        payload: { apt: ['ripgrep'], npm: [] },
        userId: 'telegram:admin',
        notify: vi.fn(),
      }),
    ).rejects.toThrow('config unavailable');

    const events = getAuditEvents({ limit: 2 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['apply_install_packages', 'failed'],
      ['apply_install_packages', 'requested'],
    ]);
    expect(events[0]).toMatchObject({
      action: 'apply_install_packages',
      status: 'failed',
      target_kind: 'config',
      target_id: 'ag-audit',
      summary: expect.stringContaining('config unavailable'),
    });
  });

  it('audits install_packages rebuild failure without restart audit', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    vi.mocked(buildAgentGroupImage).mockRejectedValueOnce(new Error('rebuild failed'));

    await applyInstallPackages({
      session,
      payload: { apt: ['ripgrep'], npm: [] },
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    const events = getAuditEvents({ limit: 4 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['rebuild_agent_image', 'failed'],
      ['apply_install_packages', 'succeeded'],
      ['apply_install_packages', 'requested'],
    ]);
    expect(events[0]).toMatchObject({
      action: 'rebuild_agent_image',
      status: 'failed',
      target_kind: 'config',
      target_id: 'ag-audit',
      summary: expect.stringContaining('rebuild failed'),
    });
  });

  it('audits install_packages restart failure after rebuild success', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    vi.mocked(killContainer).mockImplementationOnce(() => {
      throw new Error('kill failed');
    });

    await expect(
      applyInstallPackages({
        session,
        payload: { apt: ['ripgrep'], npm: [] },
        userId: 'telegram:admin',
        notify: vi.fn(),
      }),
    ).rejects.toThrow('kill failed');

    const events = getAuditEvents({ limit: 5 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['restart_agent_container', 'failed'],
      ['rebuild_agent_image', 'succeeded'],
      ['apply_install_packages', 'succeeded'],
      ['apply_install_packages', 'requested'],
    ]);
    expect(events[0]).toMatchObject({
      action: 'restart_agent_container',
      status: 'failed',
      target_kind: 'container',
      target_id: 'sess-audit',
      summary: expect.stringContaining('kill failed'),
    });
  });

  it('audits add_mcp_server without storing raw env values', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();

    await applyAddMcpServer({
      session,
      payload: {
        name: 'search',
        command: 'node',
        args: ['server.js'],
        env: { API_KEY: 'secret-value', BASE_URL: 'https://example.test' },
      },
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    const events = getAuditEvents({ limit: 3 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['restart_agent_container', 'succeeded'],
      ['apply_add_mcp_server', 'succeeded'],
      ['apply_add_mcp_server', 'requested'],
    ]);
    const event = events[1];
    expect(event).toMatchObject({
      action: 'apply_add_mcp_server',
      status: 'succeeded',
      target_kind: 'config',
      target_id: 'ag-audit',
    });
    expect(event.metadata_json).not.toContain('secret-value');
    expect(JSON.parse(event.metadata_json)).toMatchObject({
      serverName: 'search',
      envKeys: ['API_KEY', 'BASE_URL'],
      restart: 'container_killed_for_next_message',
    });
  });

  it('audits add_mcp_server restart failure without losing config mutation audit', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    vi.mocked(killContainer).mockImplementationOnce(() => {
      throw new Error('kill failed');
    });

    await expect(
      applyAddMcpServer({
        session,
        payload: {
          name: 'search',
          command: 'node',
          args: [],
          env: { API_KEY: 'secret-value' },
        },
        userId: 'telegram:admin',
        notify: vi.fn(),
      }),
    ).rejects.toThrow('kill failed');

    const events = getAuditEvents({ limit: 4 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['restart_agent_container', 'failed'],
      ['apply_add_mcp_server', 'succeeded'],
      ['apply_add_mcp_server', 'requested'],
    ]);
    expect(events[0].metadata_json).not.toContain('secret-value');
    expect(JSON.parse(events[0].metadata_json)).toMatchObject({ envKeys: ['API_KEY'] });
  });

  it('audits add_mcp_server config mutation failure without storing raw env values', async () => {
    seedAgentGroup();
    seedMessagingGroup();
    const session = seedSession();
    vi.mocked(saveGroupConfig).mockImplementationOnce(() => {
      throw new Error('config unavailable');
    });

    await expect(
      applyAddMcpServer({
        session,
        payload: {
          name: 'search',
          command: 'node',
          args: [],
          env: { API_KEY: 'secret-value' },
        },
        userId: 'telegram:admin',
        notify: vi.fn(),
      }),
    ).rejects.toThrow('config unavailable');

    const events = getAuditEvents({ limit: 2 });
    expect(events.map((event) => [event.action, event.status])).toEqual([
      ['apply_add_mcp_server', 'failed'],
      ['apply_add_mcp_server', 'requested'],
    ]);
    expect(events[0]).toMatchObject({
      action: 'apply_add_mcp_server',
      status: 'failed',
      target_kind: 'config',
      target_id: 'ag-audit',
      summary: expect.stringContaining('config unavailable'),
    });
    expect(events[0].metadata_json).not.toContain('secret-value');
    expect(JSON.parse(events[0].metadata_json)).toMatchObject({ envKeys: ['API_KEY'] });
  });
});
