import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('@chat-adapter/telegram', () => ({
  createTelegramAdapter: vi.fn(() => ({ name: 'telegram' })),
}));

vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: () => {},
}));

vi.mock('../env.js', () => ({
  readEnvFile: () => ({ TELEGRAM_BOT_TOKEN: 'test-token' }),
}));

const tryClaimPairingMock = vi.hoisted(() => vi.fn());
const readPairingMessageStateMock = vi.hoisted(() => vi.fn());
const completePairingRegistrationMock = vi.hoisted(() => vi.fn());
const failPairingRegistrationMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./telegram-pairing.js', () => ({
  tryClaimPairingInCurrentTransaction: tryClaimPairingMock,
  readPairingCandidateState: readPairingMessageStateMock,
  extractCode: (text: string, botUsername: string) => {
    const trimmed = text.trim();
    const addressed = trimmed.match(new RegExp(`^@${botUsername}\\s+(\\d{4})$`, 'i'));
    if (addressed) return addressed[1];
    return trimmed.match(/^\d{4}$/)?.[0] ?? null;
  },
  completePairingRegistration: completePairingRegistrationMock,
  failPairingRegistration: failPairingRegistrationMock,
  extractPairingCandidateCode: (text: string) => text.trim().match(/^(?:@\S+\s+)?(\d{4})$/)?.[1] ?? null,
}));

vi.mock('../db/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/connection.js')>();
  return {
    ...actual,
    getDb: () => ({ transaction: (work: () => unknown) => work }),
  };
});

const getMessagingGroupByPlatformMock = vi.hoisted(() => vi.fn());
const createMessagingGroupMock = vi.hoisted(() => vi.fn());
vi.mock('../db/messaging-groups.js', () => ({
  getMessagingGroupByPlatform: getMessagingGroupByPlatformMock,
  createMessagingGroup: createMessagingGroupMock,
  updateMessagingGroup: vi.fn(),
  runMessagingRegistrationTransaction: (work: () => unknown) => work(),
}));

const upsertUserMock = vi.hoisted(() => vi.fn());
vi.mock('../../core/permissions/db/users.js', () => ({
  upsertUser: upsertUserMock,
}));

vi.mock('../../core/permissions/db/user-roles.js', () => ({
  hasAnyOwner: vi.fn(() => true),
  grantRole: vi.fn(),
}));

import { createPairingInterceptor } from '../../core/channels/telegram.js';
import type { InboundMessage } from './adapter.js';

const PAIRING_CODE = '4821';

const codeMessage = {
  id: 'm1',
  kind: 'chat-sdk' as const,
  content: { text: PAIRING_CODE, author: { userId: '900' } },
  timestamp: '2026-07-26T00:00:00.000Z',
  isMention: false,
};

const consumedRecord = {
  code: PAIRING_CODE,
  status: 'registering' as const,
  intent: 'wire-to:soul_agent',
  registration: {
    claimId: 'claim-1',
    platformId: 'telegram:-100',
    isGroup: true,
    name: 'Ops',
    adminUserId: '900',
    consumedAt: '2026-08-07T00:00:00.000Z',
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  readPairingMessageStateMock.mockReturnValue({
    kind: 'known',
    code: PAIRING_CODE,
    createdAt: '2026-08-07T00:00:00.000Z',
  });
  tryClaimPairingMock.mockReturnValue({ kind: 'not-pairing' });
  completePairingRegistrationMock.mockImplementation(
    async (_code: string, _claimId: string, runRegistration: () => unknown) => ({
      pairing: {
        ...consumedRecord,
        status: 'consumed' as const,
        consumed: consumedRecord.registration,
        registration: undefined,
      },
      value: runRegistration(),
    }),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
  );
});

describe('createPairingInterceptor post-consume failures', () => {
  it('fails closed when the atomic pairing receipt transaction fails', async () => {
    const hostOnInbound = vi.fn(async () => {});
    const completeInboundWithoutRouting = vi.fn(
      (_platformId: string, _threadId: string | null, _message: InboundMessage) => {
        throw new Error('SQLITE_BUSY: journal terminal write failed');
      },
    );
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      waitForHostReady: async () => true,
      completeInboundWithoutRouting,
      consumeInboundAtomically: () => {
        throw new Error('SQLITE_BUSY: journal terminal write failed');
      },
    });

    await interceptor('telegram:-100', null, codeMessage);

    expect(completeInboundWithoutRouting).not.toHaveBeenCalled();
    expect(tryClaimPairingMock).not.toHaveBeenCalled();
    expect(hostOnInbound).not.toHaveBeenCalled();
  });

  it('terminalizes but does not consume a recognized pairing when shutdown wins startup', async () => {
    const hostOnInbound = vi.fn(async () => {});
    const completeInboundWithoutRouting = vi.fn(
      (_platformId: string, _threadId: string | null, _message: InboundMessage) => {},
    );
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      waitForHostReady: async () => false,
      completeInboundWithoutRouting,
    });

    await interceptor('telegram:-100', null, codeMessage);

    expect(completeInboundWithoutRouting).toHaveBeenCalledOnce();
    const terminalMessage = completeInboundWithoutRouting.mock.calls[0]![2];
    expect(JSON.stringify(terminalMessage.content)).not.toContain(PAIRING_CODE);
    expect(terminalMessage.replayDisposition).toBe('discard');
    expect(tryClaimPairingMock).not.toHaveBeenCalled();
    expect(hostOnInbound).not.toHaveBeenCalled();
  });

  it('does not forward the code-bearing message when a registration write throws', async () => {
    tryClaimPairingMock.mockReturnValue({ kind: 'claimed', record: consumedRecord });
    getMessagingGroupByPlatformMock.mockReturnValue({ id: 'mg1', channel_type: 'telegram' });
    upsertUserMock.mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked');
    });

    const hostOnInbound = vi.fn(async () => {});
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      consumeInboundAtomically: (_platformId, _threadId, _message, consume) => consume(),
    });

    await interceptor('telegram:-100', null, codeMessage);

    expect(upsertUserMock).toHaveBeenCalledOnce();
    expect(failPairingRegistrationMock).toHaveBeenCalledWith(PAIRING_CODE, 'claim-1', expect.any(Error));
    expect(hostOnInbound).not.toHaveBeenCalled();
  });

  it('fails closed when a four-digit candidate cannot be classified', async () => {
    readPairingMessageStateMock.mockImplementation(() => {
      throw new Error('pairing store unreadable');
    });

    const hostOnInbound = vi.fn(async () => {});
    const completeInboundWithoutRouting = vi.fn();
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      completeInboundWithoutRouting,
    });

    await interceptor('telegram:-100', null, codeMessage);

    expect(completeInboundWithoutRouting).toHaveBeenCalledOnce();
    expect(hostOnInbound).not.toHaveBeenCalled();
  });

  it('fails closed when the bot username is unavailable and the code is active', async () => {
    const hostOnInbound = vi.fn(async () => {});
    const completeInboundWithoutRouting = vi.fn();
    const interceptor = createPairingInterceptor(Promise.resolve(null), hostOnInbound, 'test-token', {
      completeInboundWithoutRouting,
    });

    await interceptor('telegram:-100', null, codeMessage);

    expect(completeInboundWithoutRouting).toHaveBeenCalledOnce();
    expect(tryClaimPairingMock).not.toHaveBeenCalled();
    expect(hostOnInbound).not.toHaveBeenCalled();
  });

  it('forwards a non-matching message untouched', async () => {
    readPairingMessageStateMock.mockReturnValue(null);
    tryClaimPairingMock.mockReturnValue({ kind: 'not-pairing' });

    const hostOnInbound = vi.fn(async () => {});
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token');

    await interceptor('telegram:-100', null, { ...codeMessage, content: { text: 'ordinary message' } });

    expect(hostOnInbound).toHaveBeenCalledOnce();
  });

  it('restores a non-pairing four-digit receipt before shutdown releases startup wait', async () => {
    readPairingMessageStateMock.mockReturnValue({ kind: 'ordinary', code: '2026' });
    const onInboundObserved = vi.fn();
    const hostOnInbound = vi.fn(async () => {});
    const completeInboundWithoutRouting = vi.fn();
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      onInboundObserved,
      waitForHostReady: async () => false,
      completeInboundWithoutRouting,
    });

    await interceptor('telegram:-100', null, { ...codeMessage, content: { text: '2026' } });

    expect(onInboundObserved).toHaveBeenCalledWith(
      'telegram:-100',
      null,
      expect.objectContaining({ content: { text: '2026' } }),
    );
    expect(completeInboundWithoutRouting).not.toHaveBeenCalled();
    expect(hostOnInbound).not.toHaveBeenCalled();
  });

  it('does not let an earlier ordinary message claim a code created while startup is waiting', async () => {
    readPairingMessageStateMock.mockReturnValue({ kind: 'ordinary', code: PAIRING_CODE });
    tryClaimPairingMock.mockReturnValue({ kind: 'claimed', record: consumedRecord });
    const onInboundObserved = vi.fn();
    const hostOnInbound = vi.fn(async () => {});
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      onInboundObserved,
      waitForHostReady: async () => true,
    });

    await interceptor('telegram:-100', null, { ...codeMessage, content: { text: PAIRING_CODE } });

    expect(onInboundObserved).toHaveBeenCalledOnce();
    expect(tryClaimPairingMock).not.toHaveBeenCalled();
    expect(hostOnInbound).toHaveBeenCalledOnce();
  });

  it('captures ordinary state before waiting for the bot username', async () => {
    let resolveUsername: ((username: string | null) => void) | undefined;
    const username = new Promise<string | null>((resolve) => {
      resolveUsername = resolve;
    });
    readPairingMessageStateMock.mockReturnValue({ kind: 'ordinary', code: PAIRING_CODE });
    tryClaimPairingMock.mockReturnValue({ kind: 'claimed', record: consumedRecord });
    const hostOnInbound = vi.fn(async () => {});
    const interceptor = createPairingInterceptor(username, hostOnInbound, 'test-token');

    const work = interceptor('telegram:-100', null, codeMessage);
    expect(readPairingMessageStateMock).toHaveBeenCalledOnce();
    readPairingMessageStateMock.mockReturnValue({
      kind: 'known',
      code: PAIRING_CODE,
      createdAt: '2026-08-07T00:00:01.000Z',
    });
    resolveUsername!('mybot');
    await work;

    expect(readPairingMessageStateMock).toHaveBeenCalledOnce();
    expect(tryClaimPairingMock).not.toHaveBeenCalled();
    expect(hostOnInbound).toHaveBeenCalledOnce();
  });

  it('handles an arrival-time wrong guess through the atomic journal transaction', async () => {
    readPairingMessageStateMock.mockReturnValue({
      kind: 'wrong-attempt',
      code: PAIRING_CODE,
      pending: [{ code: '7319', createdAt: '2026-08-07T00:00:00.000Z' }],
    });
    tryClaimPairingMock.mockReturnValue({ kind: 'rejected' });
    const consumeInboundAtomically = vi.fn((_platformId, _threadId, _message, consume) => consume());
    const hostOnInbound = vi.fn(async () => {});
    const completeInboundWithoutRouting = vi.fn();
    const interceptor = createPairingInterceptor(Promise.resolve('mybot'), hostOnInbound, 'test-token', {
      waitForHostReady: async () => true,
      consumeInboundAtomically,
      completeInboundWithoutRouting,
    });

    await interceptor('telegram:-100', null, codeMessage);

    expect(consumeInboundAtomically).toHaveBeenCalledOnce();
    expect(tryClaimPairingMock).toHaveBeenCalledOnce();
    expect(completeInboundWithoutRouting).not.toHaveBeenCalled();
    expect(hostOnInbound).not.toHaveBeenCalled();
  });
});
