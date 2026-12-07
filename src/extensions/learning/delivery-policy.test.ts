import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeliveryPolicyMessage, DeliveryPolicySession } from '../../shared/contracts/delivery-policy.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import {
  createLearningDeliveryPolicy,
  STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
  shouldSuppressStaleLearningReply,
} from './delivery-policy.js';

const learningDeliveryPolicy = createLearningDeliveryPolicy({ recordRuntimeEvent: vi.fn() });

vi.mock('../../shared/db/agent-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/agent-groups.js')>();
  return { ...actual, getAgentGroup: vi.fn() };
});

const session: DeliveryPolicySession = {
  id: 'session-1',
  agent_group_id: 'ordinary-group',
  messaging_group_id: 'messaging-1',
  thread_id: null,
  logical_channel_id: null,
  status: 'active',
  container_status: 'idle',
  last_active: null,
  created_at: '2026-08-07T00:00:00.000Z',
};

function ordinaryMessage(): DeliveryPolicyMessage {
  return {
    id: 'out-1',
    kind: 'chat',
    platform_id: 'telegram:1',
    channel_type: 'telegram',
    thread_id: null,
    in_reply_to: null,
    content: { text: 'ordinary reply' },
  };
}

describe('learning delivery policy', () => {
  beforeEach(() => {
    vi.mocked(getAgentGroup).mockReset();
    vi.mocked(getAgentGroup).mockReturnValue(undefined);
  });

  it('is an explicit contribution and preserves an ordinary non-learning message through all stages', async () => {
    const message = ordinaryMessage();
    const parsed = await learningDeliveryPolicy.afterContentParsed({ message, session, state: undefined });
    expect(parsed).toMatchObject({ decision: 'continue', message });
    if (parsed.decision !== 'continue') throw new Error('ordinary message was unexpectedly skipped');

    const authorized = await learningDeliveryPolicy.afterDestinationAuthorized({
      message: parsed.message,
      session,
      state: parsed.state,
    });
    expect(authorized).toMatchObject({ decision: 'continue', message });
    if (authorized.decision !== 'continue') throw new Error('ordinary message was unexpectedly skipped');

    const ready = await learningDeliveryPolicy.beforeChannelSend({
      message: authorized.message,
      session,
      state: authorized.state,
    });
    expect(ready).toMatchObject({ decision: 'continue', message });
    expect(learningDeliveryPolicy.componentId).toBe('module:learning');
    expect(STALE_RUNTIME_LEARNING_SUPPRESSION_ID).toBe('suppressed:stale-runtime-learning');
  });

  it('does not claim a generic retry or mark it delivered', async () => {
    const message = ordinaryMessage();
    const parsed = await learningDeliveryPolicy.afterContentParsed({ message, session, state: undefined });
    if (parsed.decision !== 'continue') throw new Error('ordinary message was unexpectedly skipped');
    const markDeliveredOnce = vi.fn(async () => undefined);
    const sendFollowUp = vi.fn(async () => null);

    await learningDeliveryPolicy.completeAttempt({
      message,
      session,
      state: parsed.state,
      attempt: {
        outcome: 'retrying',
        firstPlatformMessageId: null,
        finalPlatformMessageId: null,
        error: new Error('network down'),
        errorSummary: 'Error: network down',
        markDeliveredOnce,
        sendFollowUp,
      },
    });

    expect(markDeliveredOnce).not.toHaveBeenCalled();
    expect(sendFollowUp).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'captured'] as const)(
    'writes one generic receipt for an ordinary %s attempt',
    async (outcome) => {
      const message = ordinaryMessage();
      const parsed = await learningDeliveryPolicy.afterContentParsed({ message, session, state: undefined });
      if (parsed.decision !== 'continue') throw new Error('ordinary message was unexpectedly skipped');
      const markDeliveredOnce = vi.fn(async () => undefined);
      const sendFollowUp = vi.fn(async () => null);

      await learningDeliveryPolicy.completeAttempt({
        message,
        session,
        state: parsed.state,
        attempt: {
          outcome,
          firstPlatformMessageId: outcome === 'captured' ? 'inject-test:token' : 'telegram:message-1',
          finalPlatformMessageId: outcome === 'captured' ? 'inject-test:token' : 'telegram:message-1',
          markDeliveredOnce,
          sendFollowUp,
        },
      });

      expect(markDeliveredOnce).toHaveBeenCalledTimes(1);
      expect(markDeliveredOnce).toHaveBeenCalledWith(
        outcome === 'captured' ? 'inject-test:token' : 'telegram:message-1',
      );
      expect(sendFollowUp).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'stale capture',
      skipReason: 'stale',
      outcome: 'captured',
      firstPlatformMessageId: 'inject-test:token',
      ledgerPlatformMessageId: null,
      expected: STALE_RUNTIME_LEARNING_SUPPRESSION_ID,
    },
    {
      label: 'completed feedback live recovery',
      skipReason: 'feedback-completed',
      outcome: 'accepted',
      firstPlatformMessageId: null,
      ledgerPlatformMessageId: null,
      expected: null,
    },
    {
      label: 'completed feedback capture',
      skipReason: 'feedback-completed',
      outcome: 'captured',
      firstPlatformMessageId: 'inject-test:token',
      ledgerPlatformMessageId: null,
      expected: 'inject-test:token',
    },
    {
      label: 'visible turn capture recovery',
      skipReason: 'turn-visible',
      outcome: 'captured',
      firstPlatformMessageId: 'inject-test:token',
      ledgerPlatformMessageId: 'telegram:already-visible',
      expected: 'telegram:already-visible',
    },
    {
      label: 'host command',
      skipReason: 'command',
      outcome: 'accepted',
      firstPlatformMessageId: null,
      ledgerPlatformMessageId: null,
      expected: null,
    },
  ] as const)('keeps the authoritative receipt for $label', async (testCase) => {
    const message = ordinaryMessage();
    const markDeliveredOnce = vi.fn(async () => undefined);

    await learningDeliveryPolicy.completeAttempt({
      message,
      session,
      state: {
        skipReason: testCase.skipReason,
        turnLedger:
          testCase.ledgerPlatformMessageId === null ? null : { platform_message_id: testCase.ledgerPlatformMessageId },
      },
      attempt: {
        outcome: testCase.outcome,
        firstPlatformMessageId: testCase.firstPlatformMessageId,
        finalPlatformMessageId: testCase.firstPlatformMessageId,
        markDeliveredOnce,
        sendFollowUp: vi.fn(async () => null),
      },
    });

    expect(markDeliveredOnce).toHaveBeenCalledTimes(1);
    expect(markDeliveredOnce).toHaveBeenCalledWith(testCase.expected);
  });
});

describe('stale reply suppression', () => {
  const superseded = {
    superseded: true,
    autoTriggered: false,
    adapter: { course_plan_mode: 'runtime' },
  } as unknown as Parameters<typeof shouldSuppressStaleLearningReply>[0];

  it('still suppresses a plain reply to a superseded runtime lesson turn', () => {
    expect(shouldSuppressStaleLearningReply(superseded, { text: 'next section' })).toBe(true);
  });

  it('always delivers the reply to a Host command', () => {
    expect(shouldSuppressStaleLearningReply(superseded, { text: 'current model', host_command_reply: true })).toBe(
      false,
    );
  });
});
