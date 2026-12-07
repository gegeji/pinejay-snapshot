import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  getLogicalChannel,
  getLogicalChannelBinding,
  getPrimaryLogicalChannelBinding,
  upsertLogicalChannel,
  upsertLogicalChannelBinding,
} from '../../shared/db/index.js';
import { createReviewDelivery, createSoulHandOffDelivery, ensureReviewChannel } from './review-channel.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-10-19T04:00:00.000Z');
const TOPIC = 'telegram:-100999:12460';

function group(id: string): void {
  createAgentGroup({ id, name: id, folder: id, created_at: NOW.toISOString() });
}

function bindTopic(logicalChannelId: string, threadId: string, createdAt = NOW.toISOString()): void {
  upsertLogicalChannelBinding({
    id: `lcb-${logicalChannelId}-${threadId}`,
    logical_channel_id: logicalChannelId,
    channel_type: 'telegram',
    platform_id: 'telegram:-100999',
    thread_id: threadId,
    role: 'primary',
    created_at: createdAt,
  });
}

function templateChannel(id: string): void {
  group(id);
  upsertLogicalChannel({ id, name: id, kind: 'front', agent_group_id: id, created_at: NOW.toISOString() });
}

beforeEach(() => {
  initMigratedTestDb();
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'telegram:-100999',
    name: 'supergroup',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: NOW.toISOString(),
  });
});

afterEach(() => closeDb());

describe('ensureReviewChannel', () => {
  it('does nothing on an install without soul_agent', () => {
    ensureReviewChannel(NOW);
    expect(getLogicalChannel('soul')).toBeUndefined();
  });

  it('creates the soul channel and takes over the topic the "soul" template channel was bound to', () => {
    group('soul_agent');
    group('qa_generic_soul');
    upsertLogicalChannel({
      id: 'qa_generic_soul',
      name: 'soul',
      kind: 'front',
      agent_group_id: 'qa_generic_soul',
      created_at: NOW.toISOString(),
    });
    bindTopic('qa_generic_soul', TOPIC);

    ensureReviewChannel(NOW);

    expect(getLogicalChannel('soul')).toMatchObject({ agent_group_id: 'soul_agent', kind: 'front' });
    expect(getPrimaryLogicalChannelBinding('soul')?.thread_id).toBe(TOPIC);
    expect(getPrimaryLogicalChannelBinding('qa_generic_soul')).toBeUndefined();
  });

  it('makes the topic the only primary when soul is already bound to the forum General thread', () => {
    group('soul_agent');
    upsertLogicalChannel({
      id: 'soul',
      name: 'Soul',
      kind: 'front',
      agent_group_id: 'soul_agent',
      created_at: '2026-04-30T09:09:50.403Z',
    });
    bindTopic('soul', 'telegram:-100999', '2027-01-01T00:00:00.000Z');
    templateChannel('qa_generic_soul');
    bindTopic('qa_generic_soul', TOPIC);

    ensureReviewChannel(NOW);

    expect(getPrimaryLogicalChannelBinding('soul')?.thread_id).toBe(TOPIC);
    expect(getLogicalChannelBinding('telegram', 'telegram:-100999', 'telegram:-100999')).toMatchObject({
      logical_channel_id: 'soul',
      role: 'secondary',
    });
    expect(getLogicalChannelBinding('telegram', 'telegram:-100999', TOPIC)).toMatchObject({
      logical_channel_id: 'soul',
      role: 'primary',
    });

    ensureReviewChannel(NOW);
    expect(getPrimaryLogicalChannelBinding('soul')?.thread_id).toBe(TOPIC);
    expect(getLogicalChannelBinding('telegram', 'telegram:-100999', 'telegram:-100999')?.role).toBe('secondary');
  });

  it('leaves soul alone without a template topic, and never touches other channels', () => {
    group('soul_agent');
    ensureReviewChannel(NOW);
    bindTopic('soul', 'telegram:-100999');
    templateChannel('qa_generic_other');
    bindTopic('qa_generic_other', 'telegram:-100999:7');

    ensureReviewChannel(NOW);

    expect(getPrimaryLogicalChannelBinding('soul')?.thread_id).toBe('telegram:-100999');
    expect(getPrimaryLogicalChannelBinding('qa_generic_other')?.thread_id).toBe('telegram:-100999:7');
  });
});

describe('createReviewDelivery', () => {
  it("queues the message on Soul's session for the bound topic, with the keyboard", () => {
    group('soul_agent');
    ensureReviewChannel(NOW);
    bindTopic('soul', TOPIC);
    const resolve = vi.fn(() => ({ sessionId: 'sess-soul' }));
    const send = vi.fn();
    const delivery = createReviewDelivery({ sessions: { resolve }, messages: { send } } as never);

    const keyboard = [[{ text: '有用', callback_data: 'hv:hr-1:u' }]];
    expect(delivery.send({ messageId: 'hermes-review:hr-1', text: '回顾', keyboard })).toBe('hermes-review:hr-1');

    expect(resolve).toHaveBeenCalledWith('soul_agent', {
      kind: 'logical-channel',
      logicalChannelId: 'soul',
      messagingGroupId: 'mg-1',
      threadId: TOPIC,
    });
    expect(send).toHaveBeenCalledWith('soul_agent', 'sess-soul', {
      id: 'hermes-review:hr-1',
      kind: 'chat',
      platformId: 'telegram:-100999',
      channelType: 'telegram',
      threadId: TOPIC,
      content: JSON.stringify({
        text: '回顾',
        reading_rich_html: '回顾',
        reading_markdown_v2: '回顾',
        inline_keyboard: keyboard,
      }),
    });
  });

  it('returns null when the soul channel has no binding', () => {
    const delivery = createReviewDelivery({ sessions: { resolve: vi.fn() }, messages: { send: vi.fn() } } as never);
    expect(delivery.send({ messageId: 'x', text: 't', keyboard: [] })).toBeNull();
  });
});

describe('createSoulHandOffDelivery', () => {
  const message = {
    messageId: 'hermes-review:hr-1',
    text: 'You fixed the same build error three times.',
    keyboard: [],
  };

  it("hands a review to Soul as an event while Soul's wakes are on, and sends nothing", () => {
    const direct = { send: vi.fn(() => 'sent') };
    const recordEvent = vi.fn();
    const delivery = createSoulHandOffDelivery({ direct, soulEnabled: () => true, wakesOn: () => true, recordEvent });
    expect(delivery.send(message)).toBe('hermes-review:hr-1');
    expect(direct.send).not.toHaveBeenCalled();
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentGroupId: 'hermes_agent',
        detail: { kind: 'hermes.review-handed', item: 'hr-1', text: message.text },
      }),
    );
  });

  it.each([
    { soulEnabled: true, wakesOn: false },
    { soulEnabled: false, wakesOn: true },
  ])('sends the review directly with Soul enabled=$soulEnabled and wakes on=$wakesOn', ({ soulEnabled, wakesOn }) => {
    const direct = { send: vi.fn(() => 'hermes-review:hr-1') };
    const recordEvent = vi.fn();
    const delivery = createSoulHandOffDelivery({
      direct,
      soulEnabled: () => soulEnabled,
      wakesOn: () => wakesOn,
      recordEvent,
    });
    expect(delivery.send(message)).toBe('hermes-review:hr-1');
    expect(direct.send).toHaveBeenCalledWith(message);
    expect(recordEvent).not.toHaveBeenCalled();
  });
});
