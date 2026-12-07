import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { createGrant, getGrant } from './browser-gateway-grants.js';
import { browserGatewayApprovalContribution } from './approval.js';

const handler = browserGatewayApprovalContribution.actions.find(
  (action) => action.action === 'browser_gateway_foreground',
)!.handle;

import type { Session } from '../../shared/types.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const session: Session = {
  id: 's1',
  agent_group_id: 'qa_agent',
  messaging_group_id: 'mg1',
  thread_id: null,
  status: 'active',
  created_at: new Date().toISOString(),
} as unknown as Session;

const notifyMock = vi.fn();

beforeEach(() => {
  initMigratedTestDb();
  notifyMock.mockReset();
});

afterEach(() => {
  closeDb();
});

describe('browser gateway foreground approval handler', () => {
  it('contributes the browser_gateway_foreground action', () => {
    expect(browserGatewayApprovalContribution.componentId).toBe('browser-gateway');
    expect(handler).toBeTypeOf('function');
  });

  it('marks the matching grant approved and notifies the session', async () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: 's1',
      site: 'twitter',
      command: 'timeline',
      args_json: '{}',
      ttl_ms: 60_000,
    });

    await handler({
      session,
      payload: { token: grant.token, decision: 'approve' },
      userId: 'admin:x',
      notify: notifyMock,
    });

    expect(getGrant(grant.token)?.status).toBe('approved');
    expect(notifyMock).toHaveBeenCalledWith(expect.stringContaining('foreground approval granted'));
  });

  it('rejects the grant when payload carries decision="reject"', async () => {
    const grant = createGrant({
      agent_group_id: 'qa_agent',
      session_id: 's1',
      site: 'twitter',
      command: 'timeline',
      args_json: '{}',
      ttl_ms: 60_000,
    });

    await handler({
      session,
      payload: { token: grant.token, decision: 'reject' },
      userId: 'admin:x',
      notify: notifyMock,
    });

    expect(getGrant(grant.token)?.status).toBe('rejected');
  });

  it('notifies gracefully when the grant token is missing or unknown', async () => {
    await handler({
      session,
      payload: { decision: 'approve' },
      userId: 'admin:x',
      notify: notifyMock,
    });
    expect(notifyMock).toHaveBeenLastCalledWith(expect.stringContaining('missing a token'));

    notifyMock.mockReset();
    await handler({
      session,
      payload: { token: 'bggrnt-nope', decision: 'approve' },
      userId: 'admin:x',
      notify: notifyMock,
    });
    expect(notifyMock).toHaveBeenLastCalledWith(expect.stringContaining('not found'));
  });
});
