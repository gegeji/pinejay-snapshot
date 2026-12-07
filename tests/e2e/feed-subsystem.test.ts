import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeliveryActionHandler, DeliveryActionSession } from '../../src/shared/contracts/delivery-action.js';

import { closeFeedDb, openFeedDb } from '../../src/extensions/feeds/db.js';
import { notifyDeadSource } from '../../src/extensions/feeds/dead-alert.js';
import { tickFetchers } from '../../src/extensions/feeds/orchestrator.js';
import {
  insertBriefing,
  insertScore,
  insertSource,
  selectInPoolToday,
  selectPending,
  upsertItems,
} from '../../src/extensions/feeds/queries.js';

const NOW = new Date('2026-05-08T12:00:00.000Z');
const BRIEFING_DATE = '2026-05-08';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;
let deliveryActionHandlers: Map<string, DeliveryActionHandler>;
let writeOutboundDirect: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-e2e-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
  deliveryActionHandlers = new Map();
  writeOutboundDirect = vi.fn();
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.doUnmock('../../src/extensions/feeds/db.js');
  vi.doUnmock('../../src/shared/db/logical-channels.js');
  vi.doUnmock('../../src/shared/db/messaging-groups.js');
  vi.doUnmock('../../src/shared/db/connection.js');
  vi.doUnmock('../../src/core/destinations/agent-destinations.js');
  vi.doUnmock('../../src/core/session/session-manager.js');
  vi.doUnmock('../../src/extensions/feeds/telegraph.js');
  vi.resetModules();
  vi.useRealTimers();
});

describe('feed subsystem e2e', () => {
  it('runs one X hourly scoring tick and one daily briefing assembly with mocked Codex work', async () => {
    insertSource(db, { kind: 'x_user', identifier: '@nanoclaw-test' });
    const x = vi.fn().mockImplementation((feedDb: typeof db, sourceId: number) =>
      Promise.resolve({
        inserted: upsertItems(feedDb, sourceId, [
          tweet('tweet-1', 'Alpha signal'),
          tweet('tweet-2', 'Beta signal'),
          tweet('tweet-3', 'Gamma signal'),
          tweet('tweet-2', 'Duplicate Beta signal'),
        ]),
        cursor: null,
      }),
    );

    await tickFetchers(db, {
      x,
      rss: vi.fn(),
      jina: vi.fn(),
      podcast: vi.fn(),
      now: NOW,
    });

    await tickFetchers(db, {
      x,
      rss: vi.fn(),
      jina: vi.fn(),
      podcast: vi.fn(),
      now: NOW,
    });

    expect(countRows('feed_items')).toBe(3);
    expect(x).toHaveBeenCalledTimes(2);

    const pending = selectPending(db, 10);
    expect(pending.map((item) => item.external_id)).toEqual(['tweet-1', 'tweet-2', 'tweet-3']);

    await installFeedDeliveryBridge();
    await runMockHourlyScoreTick(pending);

    const pool = selectInPoolToday(db, BRIEFING_DATE);
    const contentMd = await runMockDailyAssemblyTick(pool);

    const inPoolScoreCount = db
      .prepare('SELECT count(*) AS count FROM feed_scores WHERE in_pool = 1 AND tier = 1')
      .get() as { count: number };
    const briefing = db.prepare('SELECT item_count FROM feed_briefings').get() as { item_count: number };

    expect(countRows('feed_scores')).toBe(3);
    expect(inPoolScoreCount.count).toBe(3);
    expect(countRows('feed_briefings')).toBe(1);
    expect(briefing.item_count).toBeGreaterThan(0);
    expect(writeOutboundDirect).toHaveBeenCalledOnce();
    const enqueuedCall = (writeOutboundDirect as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
    expect(enqueuedCall[0]).toBe('feed_intel');
    expect(enqueuedCall[1]).toBe('sess-feed-e2e');
    const enqueuedRow = enqueuedCall[2] as {
      kind: string;
      platformId: string;
      channelType: string;
      threadId: string;
      content: string;
    };
    expect(enqueuedRow).toMatchObject({
      kind: 'chat',
      platformId: 'telegram:-1000000000001',
      channelType: 'telegram',
      threadId: 'telegram:-1000000000001:337',
    });
    const decodedContent = JSON.parse(enqueuedRow.content) as {
      text: string;
      inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(decodedContent.text).toBe(contentMd);
    expect(decodedContent.inline_keyboard).toEqual([
      [{ text: '目录', callback_data: expect.stringMatching(/^rr:[^:]+:directory:0$/) }],
    ]);
    const recordedBriefing = db
      .prepare('SELECT briefing_date, item_count, silent FROM feed_briefings WHERE operation_id = ?')
      .get('briefing-2026-05-08') as {
      briefing_date: string;
      item_count: number;
      silent: number;
    };
    expect(recordedBriefing).toMatchObject({
      briefing_date: BRIEFING_DATE,
      item_count: 3,
      silent: 0,
    });
  });
});

describe('feed silent-decision e2e', () => {
  it('silent.no_new_value: pool items all in last 7 briefings → no outbound, silent row written', async () => {
    await installFeedDeliveryBridge();

    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@silent-test' });
    seedPoolWithItemsBriefedRecently(sourceId, 5, '2026-05-11');

    const recordSilent = deliveryActionHandlers.get('record_silent_briefing');
    expect(recordSilent).toBeDefined();
    await recordSilent!({ briefing_date: '2026-05-12', reason: 'no_new_value' }, feedSession(), {
      messageId: 'silent-2026-05-12-no-new-value',
    });

    expect(writeOutboundDirect).not.toHaveBeenCalled();

    const row = db.prepare(`SELECT silent, reason FROM feed_briefings WHERE briefing_date = ?`).get('2026-05-12') as
      { silent: number; reason: string } | undefined;
    expect(row).toBeDefined();
    expect(row!.silent).toBe(1);
    expect(row!.reason).toBe('no_new_value');
  });

  it('silent.fetcher_degraded: dead source in feed_state → silent row + admin alert, no user-channel send', async () => {
    await installFeedDeliveryBridge();

    const sourceId = seedDeadSource('x_user', '@dead-test');

    const recordSilent = deliveryActionHandlers.get('record_silent_briefing');
    expect(recordSilent).toBeDefined();
    await recordSilent!({ briefing_date: '2026-05-12', reason: 'fetcher_degraded' }, feedSession(), {
      messageId: 'silent-2026-05-12-fetcher-degraded',
    });

    expect(writeOutboundDirect).not.toHaveBeenCalled();

    const row = db.prepare(`SELECT silent, reason FROM feed_briefings WHERE briefing_date = ?`).get('2026-05-12') as
      { silent: number; reason: string } | undefined;
    expect(row).toBeDefined();
    expect(row!.silent).toBe(1);
    expect(row!.reason).toBe('fetcher_degraded');

    const adminAlertSpy = vi.fn();
    notifyDeadSource(db, sourceId, {
      resolveTarget: () => ({ channel_type: 'telegram', platform_id: 'telegram:-1000000000001', thread_id: null }),
      resolveSessionId: () => 'sess-feed-e2e',
      writeOutbound: adminAlertSpy,
      now: new Date('2026-05-12T14:00:00Z'),
    });

    expect(adminAlertSpy).toHaveBeenCalledOnce();
    const [calledAgentGroup, , alertRow] = adminAlertSpy.mock.calls[0] as [
      string,
      string,
      { kind: string; id: string; channelType: string },
    ];
    expect(calledAgentGroup).toBe('feed_intel');
    expect(alertRow.kind).toBe('chat');
    expect(alertRow.id).toMatch(/^feed-dead-alert-/);
    expect(alertRow.channelType).toBe('telegram');
  });
});

function seedPoolWithItemsBriefedRecently(sourceId: number, count: number, briefingDate: string): void {
  const briefingId = insertBriefing(db, {
    briefing_date: briefingDate,
    sent_at: new Date(`${briefingDate}T22:00:00Z`).toISOString(),
    content_md: '# Past briefing',
    item_count: count,
    exploration_count: 0,
    silent: false,
    operation_id: `op-past-briefing-${briefingDate}`,
    reason: null,
  });

  for (let i = 0; i < count; i++) {
    const extId = `briefed-item-${i}`;
    db.prepare(
      `INSERT INTO feed_items (source_id, external_id, url, author, body, fetched_at, status)
       VALUES (?, ?, ?, ?, ?, ?, 'scored')`,
    ).run(sourceId, extId, `https://x.example.test/${extId}`, 'Test Author', `Body for ${extId}`, NOW.toISOString());

    const itemRow = db.prepare('SELECT id FROM feed_items WHERE external_id = ?').get(extId) as { id: number };

    insertScore(db, {
      item_id: itemRow.id,
      score: 7,
      in_pool: true,
      recommendation: 'include',
      reason: 'Seed score',
      model_used: 'test/seed',
      tier: 1,
      scored_at: `${briefingDate}T22:00:00.000Z`,
      operation_id: `op-score-${extId}`,
    });

    const scoreRow = db.prepare('SELECT id FROM feed_scores WHERE operation_id = ?').get(`op-score-${extId}`) as {
      id: number;
    };
    db.prepare('UPDATE feed_scores SET briefing_id = ? WHERE id = ?').run(briefingId, scoreRow.id);
  }
}

function seedDeadSource(kind: 'x_user' | 'x_home' | 'x_list' | 'rss' | 'podcast', identifier: string): number {
  const sourceId = insertSource(db, { kind, identifier });
  db.prepare(
    `INSERT OR REPLACE INTO feed_state
       (source_id, last_fetch_status, consecutive_fails, last_fetch_error, last_fetch_at, next_fetch_at)
     VALUES (?, 'dead', 5, 'connection refused', ?, NULL)`,
  ).run(sourceId, NOW.toISOString());
  return sourceId;
}

async function installFeedDeliveryBridge(): Promise<void> {
  vi.resetModules();
  vi.doMock('../../src/extensions/feeds/db.js', () => ({
    getFeedDb: () => db,
  }));
  vi.doMock('../../src/shared/db/logical-channels.js', () => ({
    getPrimaryLogicalChannelBinding: vi.fn((logicalChannelId: string) =>
      logicalChannelId === 'feed'
        ? {
            id: 'lcb-feed-topic',
            logical_channel_id: 'feed',
            channel_type: 'telegram',
            platform_id: 'telegram:-1000000000001',
            thread_id: 'telegram:-1000000000001:337',
            role: 'primary',
            created_at: NOW.toISOString(),
          }
        : undefined,
    ),
  }));
  vi.doMock('../../src/shared/db/messaging-groups.js', () => ({
    getMessagingGroupByPlatform: vi.fn((channelType: string, platformId: string) =>
      channelType === 'telegram' && platformId === 'telegram:-1000000000001'
        ? {
            id: 'mg-feed-group',
            channel_type: 'telegram',
            platform_id: 'telegram:-1000000000001',
            name: 'NanoClaw',
          }
        : undefined,
    ),
  }));
  vi.doMock('../../src/shared/db/connection.js', () => ({
    getDb: vi.fn(() => ({ kind: 'central-db' })),
    hasTable: vi.fn(() => true),
  }));
  vi.doMock('../../src/core/destinations/agent-destinations.js', () => ({
    createDestination: vi.fn(),
    getDestinationByName: vi.fn(),
    getDestinationByTarget: vi.fn(),
    normalizeName: (value: string) =>
      value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, ''),
  }));
  vi.doMock('../../src/core/session/session-manager.js', () => ({
    writeOutboundDirect,
  }));
  vi.doMock('../../src/extensions/feeds/telegraph.js', () => ({
    publishDigestPage: vi.fn(async () => 'https://telegra.ph/nanoclaw-feed-e2e'),
  }));

  const { feedDeliveryActionContribution } = await import('../../src/extensions/feeds/delivery-bridge.js');
  for (const definition of feedDeliveryActionContribution.actions) {
    deliveryActionHandlers.set(definition.action, definition.handler);
  }

  expect(deliveryActionHandlers.has('write_feed_score')).toBe(true);
  expect(deliveryActionHandlers.has('emit_daily_briefing')).toBe(true);
  expect(deliveryActionHandlers.has('record_silent_briefing')).toBe(true);
}

async function runMockHourlyScoreTick(items: ReturnType<typeof selectPending>): Promise<void> {
  const writeScore = deliveryActionHandlers.get('write_feed_score');
  expect(writeScore).toBeDefined();

  for (const [index, item] of items.entries()) {
    await writeScore!(
      {
        item_id: item.id,
        score: 9 - index,
        in_pool: true,
        recommendation: 'include',
        reason: `Mocked Tier 1 score for ${item.external_id}`,
        model_used: 'codex/gpt-5.5-test',
        tier: 1,
      },
      feedSession(),
      { messageId: `score-${item.external_id}` },
    );
  }
}

async function runMockDailyAssemblyTick(pool: ReturnType<typeof selectInPoolToday>): Promise<string> {
  const emitBriefing = deliveryActionHandlers.get('emit_daily_briefing');
  expect(emitBriefing).toBeDefined();

  await emitBriefing!(
    {
      briefing_date: BRIEFING_DATE,
      telegraph_title: '今日情报 · 测试',
      items: pool.map((item) => ({
        item_id: item.id,
        group: 'Signals',
        headline: `${item.external_id}: ${item.body}`,
        summary: `Channel summary paragraph for ${item.external_id}.`,
        paragraph: `Deep-layer paragraph for ${item.external_id}.`,
      })),
      exploration_count: 0,
    },
    feedSession(),
    { messageId: 'briefing-2026-05-08' },
  );

  const row = db.prepare('SELECT content_md FROM feed_briefings WHERE operation_id = ?').get('briefing-2026-05-08') as {
    content_md: string;
  };
  return row.content_md;
}

function feedSession(): DeliveryActionSession {
  return {
    id: 'sess-feed-e2e',
    agent_group_id: 'feed_intel',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
  };
}

function tweet(external_id: string, body: string) {
  return {
    external_id,
    url: `https://x.example.test/${external_id}`,
    author: 'NanoClaw Test',
    body,
    posted_at: '2026-05-08T11:00:00.000Z',
    fetched_at: NOW.toISOString(),
    is_retweet: false,
    is_reply: false,
    linked_urls: [],
  };
}

function countRows(table: string): number {
  const row = db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number };
  return row.count;
}
