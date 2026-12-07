import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasTable: vi.fn(() => true),
  getPendingQuestion: vi.fn(),
  getPendingApproval: vi.fn(),
  createPendingQuestion: vi.fn(),
  deletePendingQuestion: vi.fn(),
  getSession: vi.fn(),
  notify: vi.fn(async () => ({ messageId: 'm', created: true })),
}));

vi.mock('../../shared/db/connection.js', () => ({
  getDb: vi.fn(() => ({ kind: 'central-db' })),
  hasTable: mocks.hasTable,
}));
vi.mock('../../shared/db/sessions.js', () => ({
  getPendingQuestion: mocks.getPendingQuestion,
  getPendingApproval: mocks.getPendingApproval,
  createPendingQuestion: mocks.createPendingQuestion,
  deletePendingQuestion: mocks.deletePendingQuestion,
  getSession: mocks.getSession,
}));
vi.mock('../permissions/db/pending-sender-approvals.js', () => ({
  getPendingSenderApproval: vi.fn(() => undefined),
}));
vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import type { DeliveryPolicy, DeliveryPolicyStageInput } from '../../shared/contracts/delivery-policy.js';
import type { ResponseHandlerContribution } from '../../shared/contracts/response-handler.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { builtInHostRegistrations } from '../extension-runtime/built-in-registrations.js';
import { installHostCapabilities } from '../extension-runtime/delegated-capabilities.js';
import { composeDeliveryPolicy } from '../extension-runtime/hooks/delivery-policies.js';
import { composeHostResponseChain, createResponseDispatcher } from '../extension-runtime/hooks/response-handlers.js';

const payload = {
  questionId: 'q-1',
  value: 'yes',
  userId: 'tg:1',
  channelType: 'telegram',
  platformId: 'telegram:1',
  threadId: null,
};

function extensionHandler(componentId: string, result: 'unclaimed' | 'acknowledge', calls: string[]) {
  return {
    componentId,
    handlers: [
      {
        name: 'h',
        handle: async () => {
          calls.push(componentId);
          return result;
        },
      },
    ],
  } satisfies ResponseHandlerContribution;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hasTable.mockReturnValue(true);
  mocks.getPendingQuestion.mockReturnValue(undefined);
  mocks.getPendingApproval.mockReturnValue(undefined);
  mocks.getSession.mockReturnValue({ id: 'sess-1', agent_group_id: 'ag' });
  const base = createHostCapabilities();
  installHostCapabilities({ ...base, agent: { ...base.agent, notify: mocks.notify as never } });
});

describe('question card answers', () => {
  it('the built-in response chain is the extension handlers, then sender cards, approval cards and question cards', () => {
    const names = composeHostResponseChain(builtInHostRegistrations.responseHandlers).map(
      (entry) => `${entry.componentId}/${entry.name}`,
    );
    expect(names).toEqual([
      'module:logical-channel-switch/logical-channel-binding',
      'module:logical-channel-switch/channel-approval',
      'core:permissions/sender-approval',
      'core:approvals/approvals',
      'core:interactive/interactive',
    ]);
  });

  it('a click nobody else claims is answered by the interactive step', async () => {
    const calls: string[] = [];
    mocks.getPendingQuestion.mockReturnValue({
      question_id: 'q-1',
      session_id: 'sess-1',
      platform_id: 'telegram:1',
      channel_type: 'telegram',
      thread_id: null,
    });
    const dispatch = createResponseDispatcher(
      composeHostResponseChain([
        extensionHandler('module:first', 'unclaimed', calls),
        extensionHandler('module:second', 'unclaimed', calls),
      ]),
    );

    await expect(dispatch(payload)).resolves.toBe('acknowledge');
    expect(calls).toEqual(['module:first', 'module:second']);
    expect(mocks.notify).toHaveBeenCalledTimes(1);
  });

  it('an extension that claims the click keeps it from the interactive step', async () => {
    const calls: string[] = [];
    const dispatch = createResponseDispatcher(
      composeHostResponseChain([extensionHandler('module:first', 'acknowledge', calls)]),
    );

    await expect(dispatch(payload)).resolves.toBe('acknowledge');
    expect(mocks.getPendingQuestion).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('a click on a question nobody owns is reported as unclaimed', async () => {
    const dispatch = createResponseDispatcher(composeHostResponseChain([]));
    await expect(dispatch(payload)).rejects.toThrow(/No response handler claimed question q-1/);
  });
});

describe('question card delivery policy', () => {
  function stageInput(overrides: Record<string, unknown> = {}): DeliveryPolicyStageInput {
    return {
      message: {
        id: 'out-1',
        platform_id: 'telegram:1',
        channel_type: 'telegram',
        thread_id: null,
        content: {
          type: 'ask_question',
          questionId: 'q-1',
          title: 'Continue?',
          options: ['yes', 'no'],
          ...overrides,
        },
      },
      session: { id: 'sess-1', agent_group_id: 'ag' },
      state: undefined,
    } as unknown as DeliveryPolicyStageInput;
  }

  function policyWith(extension?: DeliveryPolicy): Readonly<DeliveryPolicy> {
    return composeDeliveryPolicy(
      { deliveryPolicyEntries: extension ? [{ extensionId: 'x', policy: extension }] : [] } as never,
      { recordRuntimeEvent: vi.fn() },
    );
  }

  it('registers the pending question once the destination is authorized', async () => {
    const result = await policyWith().afterDestinationAuthorized(stageInput());

    expect(result.decision).toBe('continue');
    expect(mocks.createPendingQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        question_id: 'q-1',
        session_id: 'sess-1',
        message_out_id: 'out-1',
        title: 'Continue?',
      }),
    );
  });

  it('leaves other content and approval cards alone', async () => {
    const policy = policyWith();
    await policy.afterDestinationAuthorized(stageInput({ type: 'text' }));
    mocks.getPendingApproval.mockReturnValue({ approval_id: 'q-1' });
    await policy.afterDestinationAuthorized(stageInput());
    expect(mocks.createPendingQuestion).not.toHaveBeenCalled();
  });

  it('runs after the extension policies: a skip from one ends the stage before the question is registered', async () => {
    const order: string[] = [];
    const pass: DeliveryPolicy['afterContentParsed'] = async (input) => ({ decision: 'continue', ...input });
    const skipping: DeliveryPolicy = {
      componentId: 'x',
      afterContentParsed: pass,
      afterDestinationAuthorized: async (input) => {
        order.push('extension');
        return {
          decision: 'skip',
          message: input.message,
          state: input.state,
          platformMessageId: null,
          visible: true,
          capture: 'bypass',
        };
      },
      beforeChannelSend: pass,
      completeAttempt: async () => {},
    };
    mocks.createPendingQuestion.mockImplementation(() => order.push('interactive'));

    const result = await policyWith(skipping).afterDestinationAuthorized(stageInput());
    expect(result.decision).toBe('skip');
    expect(order).toEqual(['extension']);

    const passing: DeliveryPolicy = {
      ...skipping,
      afterDestinationAuthorized: async (input) => {
        order.push('extension');
        return { decision: 'continue', ...input };
      },
    };
    order.length = 0;
    await policyWith(passing).afterDestinationAuthorized(stageInput());
    expect(order).toEqual(['extension', 'interactive']);
  });
});
