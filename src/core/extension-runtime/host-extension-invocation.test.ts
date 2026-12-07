import { describe, expect, it, vi } from 'vitest';
import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { ExtensionFailure } from '../../shared/contracts/shared/failure.js';
import { composeHostExtensions } from './compose.js';
import { buildApprovalActionTables } from './hooks/approval-actions.js';
import { publishDeliveryActionContributions, resolveDeliveryAction } from './hooks/delivery-actions.js';
import { composeResponseHandlerChain } from './hooks/response-handlers.js';
import { composeRouterPolicies } from './hooks/router.js';
import { runSweepPhases } from './hooks/sweep.js';

describe('Host extension invocation paths', () => {
  it('records a throwing channel request gate and rethrows it to the router', async () => {
    const recordEvent = vi.fn(() => 'event');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'logical-channel-switch',
          setup(api) {
            api.addRouterPolicies({
              componentId: 'module:logical-channel-switch',
              policies: {
                channelRequestGate: async () => {
                  throw new ExtensionFailure('config', 'broken', 'gate unavailable');
                },
              },
            });
          },
        }),
      ],
      { recordEvent },
    );
    const policies = composeRouterPolicies(runtime.routerPolicies);
    await expect(policies.channelRequestGate?.({} as never, { message: { id: 'inbound-1' } } as never)).rejects.toThrow(
      'gate unavailable',
    );
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'inbound-1',
        detail: expect.objectContaining({
          componentId: 'logical-channel-switch',
          failureClass: 'config',
          gated: true,
        }),
      }),
    );
  });

  it('records a failed approval action and leaves the approval unexecuted', async () => {
    const recordEvent = vi.fn(() => 'event');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'approval',
          setup(api) {
            api.addApprovalActions({
              componentId: 'approval',
              actions: [
                {
                  action: 'grant',
                  handle: async () => {
                    throw Error('apply failed');
                  },
                },
              ],
            });
          },
        }),
      ],
      { recordEvent },
    );
    const { handlers } = buildApprovalActionTables(runtime.approvalActions);
    await expect(
      handlers.get('grant')?.({
        session: { id: 'session-1', agent_group_id: 'agent-1' },
        payload: { approval_id: 'approval-1' },
        userId: 'admin',
        notify: vi.fn(),
      } as never),
    ).rejects.toThrow('apply failed');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'approval-1',
        detail: expect.objectContaining({ componentId: 'approval', gated: true }),
      }),
    );
  });

  it('continues an ordered response chain after an ordinary handler fails', async () => {
    const recordEvent = vi.fn(() => 'event');
    const next = vi.fn(async () => 'acknowledge' as const);
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'first',
          setup(api) {
            api.addResponseHandlers({
              componentId: 'first',
              handlers: [
                {
                  name: 'first',
                  handle: async () => {
                    throw Error('bad response');
                  },
                },
              ],
            });
          },
        }),
        defineHostExtension({
          id: 'second',
          setup(api) {
            api.addResponseHandlers({ componentId: 'second', handlers: [{ name: 'second', handle: next }] });
          },
        }),
      ],
      { recordEvent },
    );
    const chain = composeResponseHandlerChain(runtime.responseHandlers);
    const payload = { questionId: 'question-1' } as never;
    const dispositions = [];
    for (const entry of chain) {
      const disposition = await entry.handle(payload);
      dispositions.push(disposition);
      if (disposition !== 'unclaimed') break;
    }
    expect(dispositions).toEqual(['unclaimed', 'acknowledge']);
    expect(next).toHaveBeenCalledOnce();
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'question-1',
        detail: expect.objectContaining({ componentId: 'first', gated: false }),
      }),
    );
  });

  it('does not offer a failed channel approval response to later handlers', async () => {
    const recordEvent = vi.fn(() => 'event');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'logical-channel-switch',
          setup(api) {
            api.addResponseHandlers({
              componentId: 'module:logical-channel-switch',
              handlers: [
                {
                  name: 'channel-approval',
                  handle: async () => {
                    throw Error('authorization failed');
                  },
                },
              ],
            });
          },
        }),
      ],
      { recordEvent },
    );
    const chain = composeResponseHandlerChain(runtime.responseHandlers);
    await expect(chain[0].handle({ questionId: 'question-2' } as never)).rejects.toThrow('authorization failed');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'question-2',
        detail: expect.objectContaining({ componentId: 'logical-channel-switch', gated: true }),
      }),
    );
  });

  it('continues ordered sweep phases after a handler fails', async () => {
    const recordEvent = vi.fn(() => 'event');
    const next = vi.fn();
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'first',
          setup(api) {
            api.addSweepPhases({
              componentId: 'first',
              phases: [
                {
                  id: 'one',
                  point: 'before-wake',
                  mode: 'inline',
                  run: () => {
                    throw Error('phase failed');
                  },
                },
              ],
            });
          },
        }),
        defineHostExtension({
          id: 'second',
          setup(api) {
            api.addSweepPhases({
              componentId: 'second',
              phases: [{ id: 'two', point: 'before-wake', mode: 'inline', run: next }],
            });
          },
        }),
      ],
      { recordEvent },
    );
    await runSweepPhases(
      runtime.sweepPhases.flatMap((entry) => entry.phases),
      { session: { id: 'session-1' }, agentGroup: { id: 'agent-1' } } as never,
      { trackWork: vi.fn(), warn: vi.fn() },
    );
    expect(next).toHaveBeenCalledOnce();
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'session-1',
        detail: expect.objectContaining({ componentId: 'first', gated: false }),
      }),
    );
  });

  it('attributes a delivery action failure through the published action registry', async () => {
    const recordEvent = vi.fn(() => 'event');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'delivery',
          setup(api) {
            api.addDeliveryActions({
              componentId: 'delivery',
              actions: [
                {
                  action: 'write',
                  handler: async () => {
                    throw Error('write failed');
                  },
                },
              ],
            });
          },
        }),
      ],
      { recordEvent },
    );
    publishDeliveryActionContributions(runtime.deliveryActions);
    await expect(
      resolveDeliveryAction('write')?.({}, { id: 'session-1', agent_group_id: 'agent-1' } as never, {
        messageId: 'delivery-1',
      }),
    ).rejects.toThrow('write failed');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'delivery-1',
        detail: expect.objectContaining({ componentId: 'delivery', gated: false }),
      }),
    );
  });

  it('attributes a delivery policy stage failure and preserves delivery error handling', async () => {
    const recordEvent = vi.fn(() => 'event');
    const runtime = composeHostExtensions(
      [
        defineHostExtension({
          id: 'policy',
          setup(api) {
            api.addDeliveryPolicy({
              componentId: 'policy',
              afterContentParsed: async () => {
                throw Error('policy failed');
              },
              afterDestinationAuthorized: async (input) => ({
                decision: 'continue',
                message: input.message,
                state: input.state,
              }),
              beforeChannelSend: async (input) => ({
                decision: 'continue',
                message: input.message,
                state: input.state,
              }),
              completeAttempt: async () => undefined,
            });
          },
        }),
      ],
      { recordEvent },
    );
    const message = { id: 'delivery-2' };
    const input = { message, session: { id: 'session-1', agent_group_id: 'agent-1' }, state: null } as never;
    await expect(runtime.deliveryPolicies[0].afterContentParsed(input)).rejects.toThrow('policy failed');
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        causationId: 'delivery-2',
        detail: expect.objectContaining({ componentId: 'policy', gated: false }),
      }),
    );
  });
});
