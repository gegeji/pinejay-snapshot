import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryActionSession } from '../../shared/contracts/delivery-action.js';

const RICH_BLOCKS = [
  { type: 'heading', size: 3, text: '今日情报' },
  {
    type: 'list',
    items: [{ type: '1', value: 1, blocks: [{ type: 'paragraph', text: '第一条' }] }],
  },
];

const mocks = vi.hoisted(() => {
  return {
    handlers: new Map<string, (...args: any[]) => Promise<void>>(),
    getFeedDb: vi.fn(() => ({ kind: 'feed-db', prepare: () => ({ get: () => ({ id: 'frd_test' }) }) })),
    handleWriteFeedScore: vi.fn(),
    handleEmitDailyBriefing: vi.fn(),
    handleEmitEmailDigest: vi.fn(),
    handleRecordSilentBriefing: vi.fn(),
    deliverEmailDigest: vi.fn(),
    getPrimaryLogicalChannelBinding: vi.fn(),
    getMessagingGroupByPlatform: vi.fn(),
    hasTable: vi.fn(() => true),
    getDestinationByName: vi.fn(),
    getDestinationByTarget: vi.fn(),
    createDestination: vi.fn(),
    writeOutboundDirect: vi.fn(),
  };
});

vi.mock('./db.js', () => ({
  getFeedDb: mocks.getFeedDb,
}));

vi.mock('./delivery-handlers.js', () => ({
  handleWriteFeedScore: mocks.handleWriteFeedScore,
  handleEmitDailyBriefing: mocks.handleEmitDailyBriefing,
  handleEmitEmailDigest: mocks.handleEmitEmailDigest,
  handleRecordSilentBriefing: mocks.handleRecordSilentBriefing,
}));

vi.mock('../email/delivery.js', () => ({
  deliverEmailDigest: mocks.deliverEmailDigest,
}));

vi.mock('../../shared/db/logical-channels.js', () => ({
  getPrimaryLogicalChannelBinding: mocks.getPrimaryLogicalChannelBinding,
}));

vi.mock('../../shared/db/messaging-groups.js', () => ({
  getMessagingGroupByPlatform: mocks.getMessagingGroupByPlatform,
}));

vi.mock('../../shared/db/connection.js', () => ({
  getDb: vi.fn(() => ({ kind: 'central-db' })),
  hasTable: mocks.hasTable,
}));

vi.mock('../../core/destinations/agent-destinations.js', () => ({
  createDestination: mocks.createDestination,
  getDestinationByName: mocks.getDestinationByName,
  getDestinationByTarget: mocks.getDestinationByTarget,
  normalizeName: (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, ''),
}));

vi.mock('../../core/session/session-manager.js', () => ({
  writeOutboundDirect: mocks.writeOutboundDirect,
}));

async function loadFeedContribution() {
  const deliveryBridge = await import('./delivery-bridge.js');
  for (const definition of deliveryBridge.feedDeliveryActionContribution.actions) {
    mocks.handlers.set(definition.action, definition.handler);
  }
  return deliveryBridge;
}

function feedSession(overrides: Partial<DeliveryActionSession> = {}): DeliveryActionSession {
  return {
    id: 'sess-feed',
    agent_group_id: 'feed_intel',
    messaging_group_id: null,
    thread_id: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetModules();
  mocks.handlers.clear();
  mocks.getFeedDb.mockClear();
  mocks.handleWriteFeedScore.mockReset();
  mocks.handleEmitDailyBriefing.mockReset();
  mocks.handleEmitEmailDigest.mockReset();
  mocks.handleRecordSilentBriefing.mockReset();
  mocks.deliverEmailDigest.mockReset();
  mocks.getPrimaryLogicalChannelBinding.mockReset();
  mocks.getMessagingGroupByPlatform.mockReset();
  mocks.hasTable.mockReset().mockReturnValue(true);
  mocks.getDestinationByName.mockReset();
  mocks.getDestinationByTarget.mockReset();
  mocks.createDestination.mockReset();
  mocks.writeOutboundDirect.mockReset();
});

describe('feed delivery bridge', () => {
  it('contributes exactly the three feed actions without registering at import time', async () => {
    const { feedDeliveryActionContribution } = await loadFeedContribution();

    expect(feedDeliveryActionContribution.componentId).toBe('feeds');
    expect(feedDeliveryActionContribution.actions.map(({ action }) => action)).toEqual([
      'write_feed_score',
      'emit_daily_briefing',
      'record_silent_briefing',
    ]);
  });

  it('enqueues non-silent briefings to the feed logical channel binding', async () => {
    mocks.getPrimaryLogicalChannelBinding.mockReturnValue({
      id: 'lcb-feed-topic',
      logical_channel_id: 'feed',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:337',
      role: 'primary',
    });
    mocks.getMessagingGroupByPlatform.mockReturnValue({
      id: 'mg-feed-group',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      name: 'NanoClaw',
    });
    mocks.handleEmitDailyBriefing.mockImplementation(async (_db, _content, deps, _operationId) => {
      await deps.sendMessage('# Digest\n', [], 0);
    });
    await loadFeedContribution();

    const handler = mocks.handlers.get('emit_daily_briefing');
    expect(handler).toBeDefined();
    await handler!({ action: 'emit_daily_briefing', briefing_date: '2026-05-08' }, feedSession(), {
      messageId: 'out-action-1',
    });

    expect(mocks.getPrimaryLogicalChannelBinding).toHaveBeenCalledWith('feed');
    expect(mocks.getMessagingGroupByPlatform).toHaveBeenCalledWith('telegram', 'telegram:-1000000000001');
    expect(mocks.createDestination).toHaveBeenCalledWith({
      agent_group_id: 'feed_intel',
      local_name: 'nanoclaw',
      target_type: 'channel',
      target_id: 'mg-feed-group',
      created_at: expect.any(String),
    });
    expect(mocks.writeOutboundDirect).toHaveBeenCalledWith(
      'feed_intel',
      'sess-feed',
      expect.objectContaining({
        kind: 'chat',
        platformId: 'telegram:-1000000000001',
        channelType: 'telegram',
        threadId: 'telegram:-1000000000001:337',
        content: expect.any(String),
      }),
    );
  });

  it('attaches explicit blocks and γ feedback keyboard to normal Telegram briefings', async () => {
    mocks.getPrimaryLogicalChannelBinding.mockReturnValue({
      id: 'lcb-feed-topic',
      logical_channel_id: 'feed',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:337',
      role: 'primary',
    });
    mocks.getMessagingGroupByPlatform.mockReturnValue({
      id: 'mg-feed-group',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      name: 'NanoClaw',
    });
    mocks.handleEmitDailyBriefing.mockImplementation(async (_db, _content, deps, _operationId) => {
      await deps.sendMessage(
        '# Digest\n',
        [
          { id: 101, label: 'DeepSeek 降价' },
          { id: 102, label: '谷歌承认落后' },
        ],
        7,
        RICH_BLOCKS,
      );
    });
    await loadFeedContribution();

    const handler = mocks.handlers.get('emit_daily_briefing');
    await handler!({ action: 'emit_daily_briefing', briefing_date: '2026-05-08' }, feedSession(), {
      messageId: 'out-action-2',
    });

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
    const enqueued = mocks.writeOutboundDirect.mock.calls[0][2] as { content: string };
    const parsed = JSON.parse(enqueued.content) as {
      text: string;
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
      telegram_direct: { blocks?: unknown[] };
    };
    expect(parsed.text).toBe('# Digest\n');
    expect((parsed as { feed_briefing_id?: number }).feed_briefing_id).toBe(7);
    expect(parsed.telegram_direct).toEqual({ blocks: RICH_BLOCKS });
    expect(parsed).not.toHaveProperty('feed_digest_body');
    expect(parsed.inline_keyboard).toEqual([[{ text: '目录', callback_data: 'rr:frd_test:directory:0' }]]);
  });

  it('omits inline_keyboard for non-Telegram briefings', async () => {
    mocks.getPrimaryLogicalChannelBinding.mockReturnValue({
      id: 'lcb-feed-wechat',
      logical_channel_id: 'feed',
      channel_type: 'wechat',
      platform_id: 'wechat:room-123',
      thread_id: null,
      role: 'primary',
    });
    mocks.getMessagingGroupByPlatform.mockReturnValue({
      id: 'mg-feed-wechat',
      channel_type: 'wechat',
      platform_id: 'wechat:room-123',
      name: 'WeChat Feed',
    });
    mocks.handleEmitDailyBriefing.mockImplementation(async (_db, _content, deps, _operationId) => {
      await deps.sendMessage(
        '# Digest\n',
        [
          { id: 101, title: 'A' },
          { id: 102, title: 'B' },
        ],
        7,
        RICH_BLOCKS,
      );
    });
    await loadFeedContribution();

    const handler = mocks.handlers.get('emit_daily_briefing');
    await handler!({ action: 'emit_daily_briefing', briefing_date: '2026-05-08' }, feedSession(), {
      messageId: 'out-action-3',
    });

    const enqueued = mocks.writeOutboundDirect.mock.calls[0][2] as { content: string };
    const parsed = JSON.parse(enqueued.content) as Record<string, unknown>;
    expect(parsed).toMatchObject({ text: '# Digest\n', feed_briefing_id: 7 });
    expect(parsed.inline_keyboard).toBeUndefined();
  });

  it('splits a long Telegram digest at group boundaries; keyboard rides the first chunk (G8)', async () => {
    mocks.getPrimaryLogicalChannelBinding.mockReturnValue({
      id: 'lcb-feed-topic',
      logical_channel_id: 'feed',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      thread_id: 'telegram:-1000000000001:337',
      role: 'primary',
    });
    mocks.getMessagingGroupByPlatform.mockReturnValue({
      id: 'mg-feed-group',
      channel_type: 'telegram',
      platform_id: 'telegram:-1000000000001',
      name: 'NanoClaw',
    });
    const blockA = `*组A*\n1. ${'a'.repeat(2400)}`;
    const blockB = `*组B*\n2. ${'b'.repeat(2400)}`;
    const longDigest = `${blockA}\n\n${blockB}`;
    mocks.handleEmitDailyBriefing.mockImplementation(async (_db, _content, deps, _operationId) => {
      await deps.sendMessage(
        longDigest,
        [
          { id: 101, label: 'A' },
          { id: 102, label: 'B' },
        ],
        7,
        RICH_BLOCKS,
      );
    });
    await loadFeedContribution();

    const handler = mocks.handlers.get('emit_daily_briefing');
    await handler!({ action: 'emit_daily_briefing', briefing_date: '2026-05-08' }, feedSession(), {
      messageId: 'out-action-long',
    });

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(2);
    const chunk0 = JSON.parse((mocks.writeOutboundDirect.mock.calls[0][2] as { content: string }).content);
    const chunk1 = JSON.parse((mocks.writeOutboundDirect.mock.calls[1][2] as { content: string }).content);
    expect(chunk0.text).toBe(blockA);
    expect(chunk1.text).toBe(blockB);
    expect(chunk0.telegram_direct).toEqual({});
    expect(chunk1.telegram_direct).toEqual({});
    expect(chunk0.feed_briefing_id).toBe(7);
    expect(chunk1.feed_briefing_id).toBeUndefined();
    expect(chunk1.inline_keyboard).toBeUndefined();
    expect(chunk0).not.toHaveProperty('feed_digest_body');
    expect(chunk1).not.toHaveProperty('feed_digest_body');
    expect(chunk0.inline_keyboard).toEqual([[{ text: '目录', callback_data: 'rr:frd_test:directory:0' }]]);
  });
});

describe('splitBodyForTelegram', () => {
  it('returns the text unchanged when it already fits', async () => {
    const { splitBodyForTelegram } = await import('./delivery-bridge.js');
    expect(splitBodyForTelegram('short body', 4096)).toEqual(['short body']);
  });

  it('packs whole groups and breaks at the \\n\\n boundary so a header never orphans', async () => {
    const { splitBodyForTelegram } = await import('./delivery-bridge.js');
    const g = (h: string, n: number) => `*${h}*\n${n}. ${'x'.repeat(40)}`;
    const body = [g('A', 1), g('B', 2), g('C', 3)].join('\n\n');
    const chunks = splitBodyForTelegram(body, 60);
    expect(chunks).toEqual([g('A', 1), g('B', 2), g('C', 3)]);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(60);
  });

  it('counts CJK as one unit per character, as Telegram does', async () => {
    const { splitBodyForTelegram } = await import('./delivery-bridge.js');
    const body = `${'中'.repeat(30)}\n\n${'文'.repeat(30)}`;
    const chunks = splitBodyForTelegram(body, 30);
    expect(chunks).toEqual(['中'.repeat(30), '文'.repeat(30)]);
  });

  it('counts an emoji as two UTF-16 units, as Telegram does, so emoji-heavy chunks stay under the limit', async () => {
    const { splitBodyForTelegram } = await import('./delivery-bridge.js');
    const first = '📈'.repeat(20);
    const second = '🔥'.repeat(20);
    const chunks = splitBodyForTelegram(`${first}\n\n${second}`, 60);
    expect(chunks).toEqual([first, second]);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(60);
  });

  it('keeps each numbered headline attached to its summary when one group spans chunks', async () => {
    const { splitBodyForTelegram } = await import('./delivery-bridge.js');
    const body = ['*模型*', '1. 第一条', '第一条的摘要段。', '2. 第二条', '第二条的摘要段。'].join('\n');
    const chunks = splitBodyForTelegram(body, 28);

    expect(chunks).toEqual(['*模型*\n1. 第一条\n第一条的摘要段。', '2. 第二条\n第二条的摘要段。']);
    expect(chunks[0]).toContain('1. 第一条\n第一条的摘要段。');
    expect(chunks[1]).toContain('2. 第二条\n第二条的摘要段。');
  });
});

describe('record_silent_briefing delivery bridge', () => {
  it('registers record_silent_briefing and delegates to handler', async () => {
    await loadFeedContribution();

    const handler = mocks.handlers.get('record_silent_briefing');
    expect(handler).toBeDefined();
    await handler!({ briefing_date: '2026-05-12', reason: 'no_new_value' }, feedSession(), { messageId: 'op-1' });
    expect(mocks.handleRecordSilentBriefing).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'feed-db' }),
      { briefing_date: '2026-05-12', reason: 'no_new_value' },
      'op-1',
    );
  });
});

describe('buildFeedbackInlineKeyboard — numbered compact buttons', () => {
  it('renders one row of three number-anchored buttons per item; callback_data carries item id + briefing id', async () => {
    const { buildFeedbackInlineKeyboard } = await import('./delivery-bridge.js');

    const kb = buildFeedbackInlineKeyboard(
      [
        { id: 101, label: 'DeepSeek 降价' },
        { id: 102, label: '谷歌承认落后' },
      ],
      7,
      12,
    );

    expect(kb.inline_keyboard).toEqual([
      [
        { text: '1 👎', callback_data: 'fb:negative_source:101:7' },
        { text: '1 🔇', callback_data: 'fb:negative_kind:101:7' },
        { text: '1 🌟', callback_data: 'fb:positive:101:7' },
      ],
      [
        { text: '2 👎', callback_data: 'fb:negative_source:102:7' },
        { text: '2 🔇', callback_data: 'fb:negative_kind:102:7' },
        { text: '2 🌟', callback_data: 'fb:positive:102:7' },
      ],
    ]);
  });

  it('caps buttoned rows at the feedbackButtonLimit; the rest rely on the reply fallback', async () => {
    const { buildFeedbackInlineKeyboard } = await import('./delivery-bridge.js');

    const kb = buildFeedbackInlineKeyboard(
      Array.from({ length: 30 }, (_, index) => ({ id: index + 1, label: `Item ${index + 1}` })),
      10,
      12,
    );

    expect(kb.inline_keyboard).toHaveLength(12);
    expect(kb.inline_keyboard.at(-1)![0]!.text).toBe('12 👎');
    expect(kb.inline_keyboard.at(-1)![0]!.callback_data).toBe('fb:negative_source:12:10');
  });

  it("never exceeds Telegram's hard 33-item (99-button) ceiling even when the limit is larger", async () => {
    const { buildFeedbackInlineKeyboard, FEEDBACK_INLINE_KEYBOARD_ITEM_LIMIT } = await import('./delivery-bridge.js');

    const kb = buildFeedbackInlineKeyboard(
      Array.from({ length: 58 }, (_, index) => ({ id: index + 1, label: `Item ${index + 1}` })),
      10,
      100,
    );

    expect(FEEDBACK_INLINE_KEYBOARD_ITEM_LIMIT).toBe(33);
    expect(kb.inline_keyboard).toHaveLength(33);
    expect(kb.inline_keyboard.flat()).toHaveLength(99);
    expect(kb.inline_keyboard.at(-1)![0]!.callback_data).toBe('fb:negative_source:33:10');
  });

  it('keeps the button face number-only regardless of the item label (no CJK title to truncate)', async () => {
    const { buildFeedbackInlineKeyboard } = await import('./delivery-bridge.js');

    const kb = buildFeedbackInlineKeyboard(
      [
        { id: 42, label: null },
        { id: 43, label: 'a'.repeat(80) },
      ],
      9,
      12,
    );

    expect(kb.inline_keyboard[0]!.map((b) => b.text)).toEqual(['1 👎', '1 🔇', '1 🌟']);
    expect(kb.inline_keyboard[1]!.map((b) => b.text)).toEqual(['2 👎', '2 🔇', '2 🌟']);
  });
});
