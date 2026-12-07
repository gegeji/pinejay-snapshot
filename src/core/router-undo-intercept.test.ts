import Database from 'better-sqlite3';
import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { applyMigrations as applyFeedMigrations } from '../extensions/feeds/migrations/index.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const undoMock = vi.fn().mockResolvedValue({ undone_rule_ids: ['fb-stub'], message: '已撤销最近一条规则 (fb-stub)' });
vi.mock('../extensions/feedback/undo.js', () => ({
  undoMostRecentAutoRule: undoMock,
}));

let mockFeedDb: Database.Database | null = null;
vi.mock('../extensions/feeds/db.js', () => ({
  getFeedDb: () => {
    if (!mockFeedDb) throw new Error('mockFeedDb not initialized in test setup');
    return mockFeedDb;
  },
  openFeedDb: () => {
    if (!mockFeedDb) throw new Error('mockFeedDb not initialized in test setup');
    return mockFeedDb;
  },
  closeFeedDb: vi.fn(),
  shutdownFeedDb: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-undo' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-undo';

function now(): string {
  return new Date().toISOString();
}

async function seedDeliveredDigest(): Promise<string> {
  const { resolveBackendSession, inboundDbPath, outboundDbPath } = await import('./session/session-manager.js');
  createAgentGroup({
    id: 'feed_intel',
    name: 'Feed Intel',
    folder: 'feed_intel',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-evening',
    channel_type: 'telegram',
    platform_id: 'telegram:1000000001',
    name: 'feed-evening-digest',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-evening-feed',
    messaging_group_id: 'mg-evening',
    agent_group_id: 'feed_intel',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'accumulate',
    session_mode: 'shared',
    priority: 100,
    created_at: now(),
  });

  const { session } = resolveBackendSession('feed_intel');
  const outDb = new Database(outboundDbPath('feed_intel', session.id));
  outDb
    .prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES ('feed-digest-out', 1, datetime('now'), 'chat', 'telegram:1000000001', 'telegram', NULL, ?)`,
    )
    .run(JSON.stringify({ text: '# Feed Digest' }));
  outDb.close();
  const inDb = new Database(inboundDbPath('feed_intel', session.id));
  inDb
    .prepare(
      `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES ('feed-digest-out', '1000000001:30', 'delivered', datetime('now'))`,
    )
    .run();
  inDb.close();
  return session.id;
}

async function replyToDigest(id: string, text: string): Promise<void> {
  const { routeInbound } = await import('./router.js');
  await routeInbound({
    channelType: 'telegram',
    platformId: 'telegram:1000000001',
    threadId: null,
    message: {
      id,
      kind: 'chat-sdk',
      content: JSON.stringify({
        sender: 'Example User',
        senderId: 'telegram:1000000001',
        text,
        replyTo: { id: '1000000001:30', sender: 'Claw', text: '# Feed Digest' },
      }),
      timestamp: now(),
    },
  });
}

async function inboundIds(sessionId: string): Promise<string[]> {
  const { inboundDbPath } = await import('./session/session-manager.js');
  const db = new Database(inboundDbPath('feed_intel', sessionId));
  const rows = db.prepare('SELECT id FROM messages_in').all() as Array<{ id: string }>;
  db.close();
  return rows.map((row) => row.id);
}

async function hostOutbound(sessionId: string) {
  const { readHostOutboundPending } = await import('./session/session-manager.js');
  return readHostOutboundPending('feed_intel', sessionId).map((entry) => entry.message);
}

describe('router undo interceptor', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    mockFeedDb = new Database(':memory:');
    applyFeedMigrations(mockFeedDb);

    undoMock.mockClear();

    const { installRouterExtensions } = await import('./router.js');
    const { feedsRouterExtensionContribution } = await import('../extensions/feeds/router-interceptors.js');
    const { feedsHost } = await import('../extensions/feeds/host-context.js');
    const { hostInstall } = await import('../shared/extension-host/host-install.js');
    const { hostExtensionSettings } = await import('../shared/extension-host/host-settings.js');
    feedsHost.set({ install: hostInstall, settings: hostExtensionSettings });
    installRouterExtensions({
      interceptors: feedsRouterExtensionContribution.interceptors!.map((entry) => ({
        ...entry,
        branches: entry.branches ?? ['reply-target'],
        componentId: 'feeds',
      })),
    });
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();
  });

  afterEach(() => {
    closeDb();
    mockFeedDb?.close();
    mockFeedDb = null;
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('intercepts "撤销" reply to feed_intel digest, never wakes container, queues ack via host outbound queue', async () => {
    const { wakeContainer } = await import('./container/container-runner.js');
    const sessionId = await seedDeliveredDigest();

    await replyToDigest('reply-undo-1', '撤销');

    expect(undoMock).toHaveBeenCalledTimes(1);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await inboundIds(sessionId)).toHaveLength(0);
    const acks = (await hostOutbound(sessionId)).filter((row) => row.id.startsWith('undo-ack-'));
    expect(acks).toHaveLength(1);
    expect(JSON.parse(acks[0].content).text).toBe('已撤销最近一条规则 (fb-stub)');
  });

  it('passes through to feed_intel for non-precise-match like "撤销那条 LEGO 的规则"', async () => {
    const { wakeContainer } = await import('./container/container-runner.js');
    const sessionId = await seedDeliveredDigest();

    await replyToDigest('reply-nuanced-undo', '撤销那条 LEGO 的规则');

    expect(undoMock).not.toHaveBeenCalled();
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect(await inboundIds(sessionId)).toContain('reply-nuanced-undo:feed_intel');
  });

  it('drops a "/help" reply to a feed digest at the gate — no feedback_alpha task, no undo intercept', async () => {
    const { wakeContainer } = await import('./container/container-runner.js');
    const sessionId = await seedDeliveredDigest();

    await replyToDigest('reply-slash-help', '/help');

    expect(undoMock).not.toHaveBeenCalled();
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await inboundIds(sessionId)).toHaveLength(0);
    expect(await hostOutbound(sessionId)).toHaveLength(0);
  });

  it('denies a "/clear" reply from an unauthorized user before feedback_alpha runs', async () => {
    const { wakeContainer } = await import('./container/container-runner.js');
    const sessionId = await seedDeliveredDigest();

    await replyToDigest('reply-slash-clear', '/clear');

    expect(undoMock).not.toHaveBeenCalled();
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await inboundIds(sessionId)).toHaveLength(0);
    const denyRows = (await hostOutbound(sessionId)).filter((row) => row.id.startsWith('deny-'));
    expect(denyRows).toHaveLength(1);
    expect(JSON.parse(denyRows[0].content).text).toBe('这个操作只有管理员可以用。');
    expect(JSON.parse(denyRows[0].content).text).toBe('这个操作只有管理员可以用。');
  });
});
