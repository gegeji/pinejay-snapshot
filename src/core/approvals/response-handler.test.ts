import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { publishApprovalActions, resetApprovalActionsForTest } from './primitive.js';
import type { ApprovalHandler } from '../../shared/contracts/approval-handler.js';
import { handleApprovalsResponse } from './response-handler.js';
import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { createPendingApproval, createSession, getPendingApproval } from '../../shared/db/sessions.js';
import type { ResponsePayload } from '../../shared/contracts/response-handler.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
import { wakeContainer } from '../container/container-runner.js';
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

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

function now(): string {
  return new Date().toISOString();
}

function seedRole(userId: string, role: 'admin' | 'owner', agentGroupId: string | null): void {
  upsertUser({ id: userId, kind: 'telegram', display_name: userId, created_at: now() });
  grantRole({ user_id: userId, role, agent_group_id: agentGroupId, granted_by: null, granted_at: now() });
}

function payload(over: Partial<ResponsePayload>): ResponsePayload {
  return {
    questionId: 'appr-1',
    value: 'approve',
    userId: 'u',
    channelType: 'telegram',
    platformId: 'p',
    threadId: null,
    ...over,
  };
}

function seedApproval(over: Partial<Parameters<typeof createPendingApproval>[0]> = {}): void {
  createPendingApproval({
    approval_id: 'appr-1',
    request_id: 'req-1',
    action: 'test-action',
    payload: '{}',
    created_at: now(),
    title: 'do the thing',
    options_json: JSON.stringify(['approve', 'reject']),
    ...over,
  });
}

describe('handleApprovalsResponse authorization (upstream 728c6a64)', () => {
  const G = 'ag-1';
  const S = 'sess-1';

  beforeEach(() => {
    vi.mocked(wakeContainer).mockClear();
    initMigratedTestDb();
    createAgentGroup({ id: G, name: 'G', folder: 'g', created_at: now() });
    createSession({
      id: S,
      agent_group_id: G,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });
  });

  afterEach(() => {
    closeDb();
    vi.restoreAllMocks();
  });

  it('applies an approval from a group admin and consumes the row', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    publishTestApprovalActions([{ action: 'test-action', handle: handler }]);
    seedRole('telegram:admin1', 'admin', G);
    seedApproval({ session_id: S, agent_group_id: G });

    const claimed = await handleApprovalsResponse(payload({ userId: 'admin1' }));

    expect(claimed).toBe('acknowledge');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(getPendingApproval('appr-1')).toBeUndefined();
  });

  it('dispatches an explicitly handled non-approve decision without waking the agent', async () => {
    const handler = vi.fn().mockResolvedValue({ wake: false });
    publishTestApprovalActions([
      { action: 'three-way-action', handle: handler, handledValues: ['approve', 'revise', 'reject'] },
    ]);
    seedRole('telegram:admin1', 'admin', G);
    seedApproval({
      session_id: S,
      agent_group_id: G,
      action: 'three-way-action',
      options_json: JSON.stringify(['approve', 'revise', 'reject']),
    });

    const claimed = await handleApprovalsResponse(payload({ userId: 'admin1', value: 'revise' }));

    expect(claimed).toBe('acknowledge');
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ selectedOption: 'revise' }));
    expect(getPendingApproval('appr-1')).toBeUndefined();
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('ignores a click from a non-admin and leaves the row pending', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    publishTestApprovalActions([{ action: 'test-action', handle: handler }]);
    seedApproval({ session_id: S, agent_group_id: G });

    const claimed = await handleApprovalsResponse(payload({ userId: 'rando' }));

    expect(claimed).toBe('claimed-without-ack');
    expect(handler).not.toHaveBeenCalled();
    expect(getPendingApproval('appr-1')).toBeDefined();
  });

  it('treats a missing responder id as unauthorized', async () => {
    const handler = vi.fn().mockResolvedValue(undefined);
    publishTestApprovalActions([{ action: 'test-action', handle: handler }]);
    seedApproval({ session_id: S, agent_group_id: G });

    await handleApprovalsResponse(payload({ userId: null }));

    expect(handler).not.toHaveBeenCalled();
    expect(getPendingApproval('appr-1')).toBeDefined();
  });

  it('a group-less approval requires owner / global admin, not a scoped group admin', async () => {
    seedRole('telegram:gadmin', 'admin', G);
    seedRole('telegram:owner1', 'owner', null);
    seedApproval({ session_id: null, agent_group_id: null });

    await handleApprovalsResponse(payload({ userId: 'gadmin' }));
    expect(getPendingApproval('appr-1')).toBeDefined();

    await handleApprovalsResponse(payload({ userId: 'owner1' }));
    expect(getPendingApproval('appr-1')).toBeUndefined();
  });
});
