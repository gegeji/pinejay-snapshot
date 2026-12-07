import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../shared/log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-delivery-policy',
    GROUPS_DIR: '/tmp/nanoclaw-test-delivery-policy/groups',
  };
});

const maybeCreateTelegramTtsDelivery = vi.hoisted(() => vi.fn());
vi.mock('../../extensions/tts/telegram.js', () => ({ maybeCreateTelegramTtsDelivery }));

import { registerChannelAdapter } from '../../shared/channels/channel-registry.js';
import type {
  DeliveryPolicy,
  DeliveryPolicyCompletionInput,
  DeliveryPolicyStageInput,
  DeliveryPolicyStageResult,
} from '../../shared/contracts/delivery-policy.js';
import { closeDb, createAgentGroup, createMessagingGroup } from '../../shared/db/index.js';
import { getCachedMessage } from '../../shared/db/message-cache.js';
import { getDeliveryStates } from '../../shared/db/session-db.js';
import { PermanentDeliveryError } from './delivery-errors.js';
import { deliverSessionMessages, setDeliveryAdapter } from './delivery.js';
import { installChannelSendMethods } from './delivery-chat-send.js';
import { telegramVoiceSendMethod } from '../../extensions/tts/send-method.js';
import { inboundDbPath, outboundDbPath, resolveSession } from '../session/session-manager.js';
import {
  clearTestDeliveryCaptures,
  registerTestDeliveryCapture,
  testDeliveryCaptureAddress,
} from './test-delivery-capture.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-test-delivery-policy';

installChannelSendMethods(async (plan, context) => (await telegramVoiceSendMethod.handle(plan, context)) ?? plan);
const CHANNEL_TYPE = 'policy-test-channel';

function now(): string {
  return new Date().toISOString();
}

function seedSession() {
  createAgentGroup({
    id: 'policy-agent',
    name: 'Policy test agent',
    folder: 'policy-agent',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'policy-group',
    channel_type: CHANNEL_TYPE,
    platform_id: 'policy-destination',
    name: 'Policy test destination',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  return resolveSession('policy-agent', 'policy-group', null, 'shared').session;
}

function insertOutbound(
  sessionId: string,
  input: {
    id: string;
    content: Record<string, unknown>;
    channelType?: string | null;
    platformId?: string | null;
    inReplyTo?: string | null;
  },
): void {
  const db = new Database(outboundDbPath('policy-agent', sessionId));
  db.prepare(
    `INSERT INTO messages_out
       (id, in_reply_to, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, ?, datetime('now'), 'chat', ?, ?, ?)`,
  ).run(
    input.id,
    input.inReplyTo ?? null,
    input.platformId === undefined ? 'policy-destination' : input.platformId,
    input.channelType === undefined ? CHANNEL_TYPE : input.channelType,
    JSON.stringify(input.content),
  );
  db.close();
}

function continueResult(input: DeliveryPolicyStageInput, state: unknown): DeliveryPolicyStageResult {
  return { decision: 'continue', message: input.message, state };
}

function passThroughPolicy(componentId: string, overrides: Partial<DeliveryPolicy> = {}): DeliveryPolicy {
  return {
    componentId,
    async afterContentParsed(input) {
      return continueResult(input, undefined);
    },
    async afterDestinationAuthorized(input) {
      return continueResult(input, undefined);
    },
    async beforeChannelSend(input) {
      return continueResult(input, undefined);
    },
    async completeAttempt({ attempt }) {
      await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
    },
    ...overrides,
  };
}

beforeEach(() => {
  maybeCreateTelegramTtsDelivery.mockReset().mockResolvedValue(null);
  clearTestDeliveryCaptures();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  registerChannelAdapter(CHANNEL_TYPE, {
    factory: () => null,
    capabilities: { maxMessageLength: 60, lengthUnit: 'utf16' },
  });
});

afterEach(() => {
  clearTestDeliveryCaptures();
  setDeliveryAdapter(null);
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('delivery policy host integration', () => {
  it('runs every stage once, carries state, completes once, and receipts the first split message', async () => {
    const session = seedSession();
    const longText = Array.from({ length: 7 }, (_, index) => `Paragraph ${index}: ${'x'.repeat(24)}`).join('\n\n');
    insertOutbound(session.id, { id: 'split-message', content: { text: longText } });

    const order: string[] = [];
    const completions: DeliveryPolicyCompletionInput[] = [];
    const afterContentParsed = vi.fn(async (input: DeliveryPolicyStageInput) => {
      order.push('after-content');
      expect(input.state).toBeUndefined();
      return continueResult(input, { checkpoint: 1 });
    });
    const afterDestinationAuthorized = vi.fn(async (input: DeliveryPolicyStageInput) => {
      order.push('after-destination');
      expect(input.state).toEqual({ checkpoint: 1 });
      return continueResult(input, { checkpoint: 2 });
    });
    const beforeChannelSend = vi.fn(async (input: DeliveryPolicyStageInput) => {
      order.push('before-send');
      expect(input.state).toEqual({ checkpoint: 2 });
      return continueResult(input, { checkpoint: 3 });
    });
    const completeAttempt = vi.fn(async (input: DeliveryPolicyCompletionInput) => {
      order.push('complete');
      completions.push(input);
      expect(input.state).toEqual({ checkpoint: 3 });
      await input.attempt.markDeliveredOnce(input.attempt.firstPlatformMessageId);
    });
    const policy: DeliveryPolicy = {
      componentId: 'test:policy-order',
      afterContentParsed,
      afterDestinationAuthorized,
      beforeChannelSend,
      completeAttempt,
    };

    const sentIds: string[] = [];
    setDeliveryAdapter({
      async deliver() {
        const id = `platform-${sentIds.length + 1}`;
        sentIds.push(id);
        return id;
      },
    });

    await deliverSessionMessages(session, policy);

    expect(sentIds.length).toBeGreaterThan(1);
    expect(order).toEqual(['after-content', 'after-destination', 'before-send', 'complete']);
    expect(afterContentParsed).toHaveBeenCalledOnce();
    expect(afterDestinationAuthorized).toHaveBeenCalledOnce();
    expect(beforeChannelSend).toHaveBeenCalledOnce();
    expect(completeAttempt).toHaveBeenCalledOnce();
    expect(completions[0]?.attempt).toMatchObject({
      outcome: 'accepted',
      firstPlatformMessageId: sentIds[0],
      finalPlatformMessageId: sentIds.at(-1),
    });

    const inDb = new Database(inboundDbPath('policy-agent', session.id));
    expect(getDeliveryStates(inDb).get('split-message')).toMatchObject({
      status: 'delivered',
      platform_message_id: sentIds[0],
    });
    inDb.close();
  });

  it('keeps the latest presentation instruction and disables host text splitting', async () => {
    const session = seedSession();
    const longText = Array.from({ length: 7 }, (_, index) => `Paragraph ${index}: ${'x'.repeat(24)}`).join('\n\n');
    insertOutbound(session.id, { id: 'unsplit-message', content: { text: longText } });

    const policy = passThroughPolicy('test:policy-presentation', {
      async afterContentParsed(input) {
        return {
          ...continueResult(input, { checkpoint: 1 }),
          presentation: { textSplitting: 'disabled' },
        };
      },
    });

    const deliver = vi.fn().mockResolvedValue('platform-unsplit');
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session, policy);

    expect(deliver).toHaveBeenCalledOnce();
    expect(JSON.parse(deliver.mock.calls[0]![4] as string)).toEqual({ text: longText });
  });

  it('keeps an ordinary structured keyboard message in one channel send', async () => {
    const session = seedSession();
    const longText = Array.from({ length: 7 }, (_, index) => `Paragraph ${index}: ${'x'.repeat(24)}`).join('\n\n');
    const inlineKeyboard = [[{ text: 'Confirm', callback_data: 'confirm' }]];
    insertOutbound(session.id, {
      id: 'structured-keyboard-message',
      content: { text: longText, inline_keyboard: inlineKeyboard },
    });

    const policy = passThroughPolicy('test:policy-default-presentation');
    const deliver = vi.fn().mockResolvedValue('platform-structured');
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session, policy);

    expect(deliver).toHaveBeenCalledOnce();
    expect(JSON.parse(deliver.mock.calls[0]![4] as string)).toEqual({
      text: longText,
      inline_keyboard: inlineKeyboard,
    });
  });

  it('lets policy-owned final controls keep the learning-style TTS path', async () => {
    const session = seedSession();
    const inlineKeyboard = [[{ text: 'Next', callback_data: 'next' }]];
    insertOutbound(session.id, { id: 'tts-controls-message', content: { text: 'Spoken lesson' } });

    let completionIds: { first: string | null; final: string | null } | null = null;
    const policy = passThroughPolicy('test:policy-tts-controls', {
      async beforeChannelSend(input) {
        input.message.content.inline_keyboard = inlineKeyboard;
        return {
          ...continueResult(input, undefined),
          presentation: { textSplitting: 'enabled-with-final-controls' },
        };
      },
      async completeAttempt({ attempt }) {
        completionIds = {
          first: attempt.firstPlatformMessageId,
          final: attempt.finalPlatformMessageId,
        };
        await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
      },
    });
    maybeCreateTelegramTtsDelivery.mockImplementation(async (input: { content: Record<string, unknown> }) => {
      expect(input.content).toEqual({ text: 'Spoken lesson' });
      return {
        kind: 'telegram_voice',
        content: { tts: { provider: 'test' } },
        files: [],
      };
    });
    const delivered: Array<{ id: string; kind: string; content: Record<string, unknown> }> = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, kind, rawContent) {
        const id = `tts-platform-${delivered.length + 1}`;
        delivered.push({ id, kind, content: JSON.parse(rawContent) as Record<string, unknown> });
        return id;
      },
    });

    await deliverSessionMessages(session, policy);

    expect(delivered).toEqual([
      { id: 'tts-platform-1', kind: 'telegram_voice', content: { tts: { provider: 'test' } } },
      {
        id: 'tts-platform-2',
        kind: 'chat',
        content: { text: '选择下一步：', inline_keyboard: inlineKeyboard },
      },
    ]);
    expect(completionIds).toEqual({ first: 'tts-platform-1', final: 'tts-platform-2' });
  });

  it('sends the voice method notice before the text when no voice note can be made', async () => {
    const session = seedSession();
    insertOutbound(session.id, { id: 'voice-unavailable', content: { text: 'Spoken lesson', voice_reply: {} } });
    maybeCreateTelegramTtsDelivery.mockImplementation(
      async (_input: unknown, deps: { notify: (text: string) => Promise<void> }) => {
        await deps.notify('⚠️ 语音回复不可用，改为发送文字。');
        return null;
      },
    );
    const policy = passThroughPolicy('test:voice-unavailable');
    const delivered: Array<{ kind: string; content: Record<string, unknown> }> = [];
    setDeliveryAdapter({
      async deliver(_channelType, _platformId, _threadId, kind, rawContent) {
        delivered.push({ kind, content: JSON.parse(rawContent) as Record<string, unknown> });
        return `platform-${delivered.length}`;
      },
    });

    await deliverSessionMessages(session, policy);

    expect(delivered).toEqual([
      { kind: 'chat', content: { text: '⚠️ 语音回复不可用，改为发送文字。' } },
      { kind: 'chat', content: { text: 'Spoken lesson', voice_reply: {} } },
    ]);
  });

  it('writes the main reply cache before a completion follow-up can block or crash', async () => {
    const session = seedSession();
    insertOutbound(session.id, { id: 'main-before-follow-up', content: { text: 'Main reply' } });

    const policy = passThroughPolicy('test:policy-follow-up-order', {
      async completeAttempt({ attempt }) {
        await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
        await attempt.sendFollowUp({ kind: 'chat', content: { text: 'Controls' } });
      },
    });
    const deliver = vi.fn(async () => {
      if (deliver.mock.calls.length === 1) return 'platform-main';
      expect(
        getCachedMessage({
          channel_type: CHANNEL_TYPE,
          platform_id: 'policy-destination',
          thread_id: null,
          platform_message_id: 'platform-main',
        }),
      ).toMatchObject({ text: 'Main reply', direction: 'outbound' });
      return 'platform-follow-up';
    });
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session, policy);

    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('preserves an authoritative skip receipt instead of reporting an inject-test capture', async () => {
    const session = seedSession();
    const captureToken = '12345678-1234-4123-8123-123456789abc';
    const captureAddress = testDeliveryCaptureAddress(captureToken);
    expect(registerTestDeliveryCapture(captureAddress, 'capture-anchor')).toBe(true);
    insertOutbound(session.id, {
      id: 'skipped-message',
      inReplyTo: 'capture-anchor',
      channelType: captureAddress.channelType,
      platformId: captureAddress.platformId,
      content: { text: 'stale response' },
    });

    const afterDestinationAuthorized = vi.fn();
    const beforeChannelSend = vi.fn();
    const completeAttempt = vi.fn(async ({ attempt }: DeliveryPolicyCompletionInput) => {
      expect(attempt).toMatchObject({
        outcome: 'accepted',
        firstPlatformMessageId: 'suppressed:test-policy',
        finalPlatformMessageId: 'suppressed:test-policy',
      });
      await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
    });
    const policy: DeliveryPolicy = {
      componentId: 'test:policy-skip',
      async afterContentParsed(input) {
        return {
          decision: 'skip',
          message: input.message,
          state: { reason: 'stale' },
          platformMessageId: 'suppressed:test-policy',
          visible: false,
          capture: 'use',
        };
      },
      afterDestinationAuthorized,
      beforeChannelSend,
      completeAttempt,
    };
    const deliver = vi.fn();
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session, policy);

    expect(deliver).not.toHaveBeenCalled();
    expect(afterDestinationAuthorized).not.toHaveBeenCalled();
    expect(beforeChannelSend).not.toHaveBeenCalled();
    expect(completeAttempt).toHaveBeenCalledOnce();
    const inDb = new Database(inboundDbPath('policy-agent', session.id));
    expect(getDeliveryStates(inDb).get('skipped-message')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'suppressed:test-policy',
    });
    inDb.close();
  });

  it('uses the same policy completion path for capture and synthesizes an id only for an empty skip receipt', async () => {
    const session = seedSession();
    const captureToken = 'abcdefab-1234-4def-8abc-abcdefabcdef';
    const captureAddress = testDeliveryCaptureAddress(captureToken);
    expect(registerTestDeliveryCapture(captureAddress, 'capture-anchor')).toBe(true);
    insertOutbound(session.id, {
      id: 'captured-skip-message',
      inReplyTo: 'capture-anchor',
      channelType: captureAddress.channelType,
      platformId: captureAddress.platformId,
      content: { text: 'captured reply' },
    });

    const expectedCaptureId = `inject-test:${captureToken}`;
    const completeAttempt = vi.fn(async ({ attempt }: DeliveryPolicyCompletionInput) => {
      expect(attempt).toMatchObject({
        outcome: 'captured',
        firstPlatformMessageId: expectedCaptureId,
        finalPlatformMessageId: expectedCaptureId,
      });
      await attempt.markDeliveredOnce(attempt.firstPlatformMessageId);
    });
    const policy: DeliveryPolicy = {
      componentId: 'test:policy-capture',
      async afterContentParsed(input) {
        return {
          decision: 'skip',
          message: input.message,
          state: { captured: true },
          platformMessageId: null,
          visible: true,
          capture: 'use',
        };
      },
      afterDestinationAuthorized: vi.fn(),
      beforeChannelSend: vi.fn(),
      completeAttempt,
    };
    const deliver = vi.fn();
    setDeliveryAdapter({ deliver });

    await deliverSessionMessages(session, policy);

    expect(deliver).not.toHaveBeenCalled();
    expect(completeAttempt).toHaveBeenCalledOnce();
    const inDb = new Database(inboundDbPath('policy-agent', session.id));
    expect(getDeliveryStates(inDb).get('captured-skip-message')).toMatchObject({
      status: 'delivered',
      platform_message_id: expectedCaptureId,
    });
    inDb.close();
  });

  it('rejects a concurrent second receipt write in the same completion', async () => {
    const session = seedSession();
    insertOutbound(session.id, { id: 'one-receipt-message', content: { text: 'hello' } });

    let receiptResults: PromiseSettledResult<void>[] = [];
    const policy = passThroughPolicy('test:policy-one-receipt', {
      async completeAttempt({ attempt }) {
        receiptResults = await Promise.allSettled([
          attempt.markDeliveredOnce(attempt.firstPlatformMessageId),
          attempt.markDeliveredOnce(attempt.firstPlatformMessageId),
        ]);
      },
    });
    setDeliveryAdapter({ deliver: vi.fn().mockResolvedValue('platform-once') });

    await deliverSessionMessages(session, policy);

    expect(receiptResults.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = receiptResults.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({ reason: expect.objectContaining({ message: expect.stringContaining('twice') }) });
    const inDb = new Database(inboundDbPath('policy-agent', session.id));
    expect(
      (
        inDb.prepare('SELECT COUNT(*) AS count FROM delivered WHERE message_out_id = ?').get('one-receipt-message') as {
          count: number;
        }
      ).count,
    ).toBe(1);
    inDb.close();
  });

  it.each([
    {
      label: 'retrying',
      adapterError: new Error('temporary transport failure'),
      expectedOutcome: 'retrying' as const,
      expectedStatus: 'retrying',
    },
    {
      label: 'permanent-cancelled',
      adapterError: new PermanentDeliveryError('destination rejected', {
        reason: 'test-permanent',
        throwSite: 'src/core/delivery/delivery-policy-integration.test.ts',
        errorClass: 'TestPermanentError',
      }),
      expectedOutcome: 'permanent-cancelled' as const,
      expectedStatus: 'cancelled',
    },
  ])('forbids a delivery receipt from a $label completion', async (scenario) => {
    const session = seedSession();
    insertOutbound(session.id, { id: `${scenario.label}-receipt-message`, content: { text: 'hello' } });

    const receiptErrors: unknown[] = [];
    const policy = passThroughPolicy(`test:policy-${scenario.label}-receipt`, {
      async completeAttempt({ attempt }) {
        expect(attempt.outcome).toBe(scenario.expectedOutcome);
        try {
          await attempt.markDeliveredOnce('must-not-be-written');
        } catch (error) {
          receiptErrors.push(error);
        }
      },
    });
    setDeliveryAdapter({
      async deliver() {
        throw scenario.adapterError;
      },
    });

    await deliverSessionMessages(session, policy);

    expect(receiptErrors).toHaveLength(1);
    expect(receiptErrors[0]).toEqual(expect.objectContaining({ message: expect.stringContaining('forbidden') }));
    const inDb = new Database(inboundDbPath('policy-agent', session.id));
    expect(getDeliveryStates(inDb).get(`${scenario.label}-receipt-message`)).toMatchObject({
      status: scenario.expectedStatus,
      platform_message_id: null,
    });
    inDb.close();
  });
});
