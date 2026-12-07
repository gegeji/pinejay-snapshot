import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../shared/log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { mockDispatch, mockNotify } = vi.hoisted(() => ({
  mockDispatch: vi.fn(),
  mockNotify: vi.fn(async () => ({ messageId: 'notified', created: true })),
}));

vi.mock('../../core/cli/dispatch.js', () => ({
  dispatch: (...args: unknown[]) => mockDispatch(...args),
}));

import type { Session } from '../../shared/types.js';
import { createCliDeliveryActionContribution } from './delivery-action.js';

const cliDeliveryActionContribution = createCliDeliveryActionContribution(mockNotify);

function baseSession(overrides?: Partial<Session>): Session {
  return {
    id: 's1',
    agent_group_id: 'g1',
    messaging_group_id: 'mg1',
    thread_id: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function getRegisteredHandler() {
  const definition = cliDeliveryActionContribution.actions.find((candidate) => candidate.action === 'cli_request');
  if (!definition) throw new Error('cli_request delivery action is missing from the CLI contribution');
  return definition.handler;
}

describe('cli_request delivery action', () => {
  beforeEach(() => {
    mockDispatch.mockReset();
    mockNotify.mockClear();
  });

  it('contributes exactly the cli_request action without registering at import time', () => {
    expect(cliDeliveryActionContribution.componentId).toBe('cli');
    expect(cliDeliveryActionContribution.actions.map(({ action }) => action)).toEqual(['cli_request']);
  });

  it('does nothing when requestId is missing', async () => {
    const handler = getRegisteredHandler();
    await handler({ command: 'groups-list', args: {} }, baseSession(), { messageId: 'm1' });

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('does nothing when command is missing', async () => {
    const handler = getRegisteredHandler();
    await handler({ requestId: 'req-1', args: {} }, baseSession(), { messageId: 'm1' });

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('dispatches with an agent CallerContext built from the session, defaulting args to {}', async () => {
    mockDispatch.mockResolvedValue({ id: 'req-1', ok: true, data: 'ok' });
    const handler = getRegisteredHandler();
    const session = baseSession({ id: 's-real', agent_group_id: 'g-real', messaging_group_id: 'mg-real' });

    await handler({ requestId: 'req-1', command: 'groups-list' }, session, { messageId: 'm1' });

    expect(mockDispatch).toHaveBeenCalledWith(
      { id: 'req-1', command: 'groups-list', args: {} },
      { caller: 'agent', sessionId: 's-real', agentGroupId: 'g-real', messagingGroupId: 'mg-real' },
    );
  });

  it('falls back to an empty string messagingGroupId when the session has none', async () => {
    mockDispatch.mockResolvedValue({ id: 'req-1', ok: true, data: null });
    const handler = getRegisteredHandler();
    const session = baseSession({ messaging_group_id: null });

    await handler({ requestId: 'req-1', command: 'x', args: {} }, session, { messageId: 'm1' });

    expect(mockDispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ messagingGroupId: '' }));
  });

  it('writes the dispatch response back as a non-trigger system message keyed by requestId', async () => {
    const response = { id: 'req-1', ok: true, data: { rows: [] } };
    mockDispatch.mockResolvedValue(response);
    const handler = getRegisteredHandler();
    const session = baseSession({ id: 's1', agent_group_id: 'g1' });

    await handler({ requestId: 'req-1', command: 'sessions-list', args: { limit: 1 } }, session, {
      messageId: 'm1',
    });

    expect(mockNotify).toHaveBeenCalledTimes(1);
    const [agentGroupId, sessionId, message, options] = mockNotify.mock.calls[0] as unknown as [
      string,
      string,
      { id: string; kind: string; content: string; route?: unknown },
      { trigger?: boolean },
    ];
    expect(agentGroupId).toBe('g1');
    expect(sessionId).toBe('s1');
    expect(message).toMatchObject({ id: 'cli-resp-req-1', kind: 'system' });
    expect(message.route).toBeUndefined();
    expect(options).toEqual({ trigger: false });
    expect(JSON.parse(message.content)).toEqual({
      type: 'cli_response',
      requestId: 'req-1',
      frame: response,
    });
  });

  it('does not write the response before dispatch resolves (no inbound.db handle held across the await)', async () => {
    let dispatchResolve!: (value: unknown) => void;
    mockDispatch.mockReturnValue(
      new Promise((resolve) => {
        dispatchResolve = resolve;
      }),
    );
    const handler = getRegisteredHandler();

    const pending = handler({ requestId: 'req-1', command: 'x', args: {} }, baseSession(), { messageId: 'm1' });

    await Promise.resolve();
    expect(mockNotify).not.toHaveBeenCalled();

    dispatchResolve({ id: 'req-1', ok: true, data: null });
    await pending;
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });
});
