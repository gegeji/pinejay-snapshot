import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingQuestion, Session } from '../../shared/types.js';

const mocks = vi.hoisted(() => ({
  hasTable: vi.fn(() => true),
  getPendingQuestion: vi.fn(),
  deletePendingQuestion: vi.fn(),
  getSession: vi.fn(),
  writeSessionMessage: vi.fn(),
  wakeContainer: vi.fn(async (_sessionId: string) => {}),
}));

vi.mock('../../shared/db/connection.js', () => ({
  getDb: vi.fn(() => ({ kind: 'central-db' })),
  hasTable: mocks.hasTable,
}));

vi.mock('../../shared/db/sessions.js', () => ({
  deletePendingQuestion: mocks.deletePendingQuestion,
  getPendingQuestion: mocks.getPendingQuestion,
  getSession: mocks.getSession,
}));

import type { AgentNotifyMessage, AgentNotifyOptions } from '../../shared/contracts/host-capabilities.js';
import type { ResponseHandler, ResponsePayload } from '../../shared/contracts/response-handler.js';
import { createInteractiveResponseHandler } from './response-handler.js';

async function notify(
  agentGroupId: string,
  sessionId: string,
  message: AgentNotifyMessage,
  options?: AgentNotifyOptions,
): Promise<{ messageId: string; created: boolean }> {
  mocks.writeSessionMessage(agentGroupId, sessionId, message, options);
  options?.onWritten?.();
  await mocks.wakeContainer(sessionId);
  return { messageId: message.id, created: true };
}

const handleResponse: ResponseHandler = createInteractiveResponseHandler(notify);

function payload(overrides: Partial<ResponsePayload> = {}): ResponsePayload {
  return {
    questionId: 'q-42',
    value: 'yes',
    userId: 'tg:5551',
    channelType: 'telegram',
    platformId: 'telegram:-100200',
    threadId: '7',
    ...overrides,
  };
}

function pendingQuestion(overrides: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    question_id: 'q-42',
    session_id: 'sess-1',
    message_out_id: 'out-1',
    platform_id: 'telegram:-100200',
    channel_type: 'telegram',
    thread_id: '7',
    title: '要继续吗？',
    options: [],
    created_at: '2026-07-20T00:00:00.000Z',
    ...overrides,
  };
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    agent_group_id: 'talk_agent',
    ...overrides,
  } as Session;
}

beforeEach(() => {
  mocks.hasTable.mockReset().mockReturnValue(true);
  mocks.getPendingQuestion.mockReset();
  mocks.deletePendingQuestion.mockReset();
  mocks.getSession.mockReset();
  mocks.writeSessionMessage.mockReset();
  mocks.wakeContainer.mockReset().mockResolvedValue(undefined);
});

describe('interactive question responses', () => {
  it('declines the click when the pending_questions table is absent', async () => {
    mocks.hasTable.mockReturnValue(false);

    await expect(handleResponse(payload())).resolves.toBe('unclaimed');
    expect(mocks.getPendingQuestion).not.toHaveBeenCalled();
    expect(mocks.deletePendingQuestion).not.toHaveBeenCalled();
  });

  it('declines a questionId that belongs to some other module', async () => {
    mocks.getPendingQuestion.mockReturnValue(undefined);

    await expect(handleResponse(payload({ questionId: 'approval-9' }))).resolves.toBe('unclaimed');
    expect(mocks.writeSessionMessage).not.toHaveBeenCalled();
    expect(mocks.wakeContainer).not.toHaveBeenCalled();
  });

  it('hands the response to the session through notify, which wakes the container', async () => {
    mocks.getPendingQuestion.mockReturnValue(pendingQuestion());
    const sess = session();
    mocks.getSession.mockReturnValue(sess);

    await expect(handleResponse(payload())).resolves.toBe('acknowledge');

    expect(mocks.writeSessionMessage).toHaveBeenCalledTimes(1);
    const [agentGroupId, sessionId, message] = mocks.writeSessionMessage.mock.calls[0]!;
    expect(agentGroupId).toBe('talk_agent');
    expect(sessionId).toBe('sess-1');
    expect(message).toMatchObject({
      kind: 'system',
      route: { platformId: 'telegram:-100200', channelType: 'telegram', threadId: '7' },
    });
    expect(message.id.startsWith('qr-q-42-')).toBe(true);
    expect(JSON.parse(message.content)).toEqual({
      type: 'question_response',
      questionId: 'q-42',
      selectedOption: 'yes',
      userId: 'tg:5551',
    });

    expect(mocks.deletePendingQuestion).toHaveBeenCalledWith('q-42');
    expect(mocks.wakeContainer).toHaveBeenCalledWith('sess-1');
    expect(mocks.deletePendingQuestion.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.wakeContainer.mock.invocationCallOrder[0]!,
    );
  });

  it('routes on the pending question row, not on where the click came from', async () => {
    mocks.getPendingQuestion.mockReturnValue(
      pendingQuestion({ platform_id: 'telegram:-100777', channel_type: 'telegram', thread_id: null }),
    );
    mocks.getSession.mockReturnValue(session());

    await handleResponse(payload({ platformId: 'telegram:-100200', threadId: '7' }));

    expect(mocks.writeSessionMessage.mock.calls[0]![2]).toMatchObject({
      route: { platformId: 'telegram:-100777', threadId: null },
    });
  });

  it('records an empty userId when the channel did not report one', async () => {
    mocks.getPendingQuestion.mockReturnValue(pendingQuestion());
    mocks.getSession.mockReturnValue(session());

    await handleResponse(payload({ userId: null }));

    expect(JSON.parse(mocks.writeSessionMessage.mock.calls[0]![2].content).userId).toBe('');
  });

  it('claims and clears the row when its session is already gone', async () => {
    mocks.getPendingQuestion.mockReturnValue(pendingQuestion());
    mocks.getSession.mockReturnValue(undefined);

    await expect(handleResponse(payload())).resolves.toBe('acknowledge');
    expect(mocks.deletePendingQuestion).toHaveBeenCalledWith('q-42');
    expect(mocks.writeSessionMessage).not.toHaveBeenCalled();
    expect(mocks.wakeContainer).not.toHaveBeenCalled();
  });

  it('deletes the pending row before waking, so a wake failure cannot replay it', async () => {
    mocks.getPendingQuestion.mockReturnValue(pendingQuestion());
    mocks.getSession.mockReturnValue(session());
    mocks.wakeContainer.mockRejectedValue(new Error('container spawn failed'));

    await expect(handleResponse(payload())).rejects.toThrow('container spawn failed');
    expect(mocks.deletePendingQuestion).toHaveBeenCalledWith('q-42');
    expect(mocks.writeSessionMessage).toHaveBeenCalledTimes(1);
  });
});
