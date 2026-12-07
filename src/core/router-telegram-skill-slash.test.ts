import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { findSession } from '../shared/db/sessions.js';
import { inboundDbPath } from './session/session-manager.js';
import type { ChannelAdapter, ChannelSetup, OutboundMessage } from '../shared/channels/adapter.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-telegram-skill-slash' };
});

const TEST_DIR = '/tmp/nanoclaw-test-telegram-skill-slash';
const AGENT_GROUP_ID = 'qa-book-skill-slash';
const MESSAGING_GROUP_ID = 'mg-telegram-skill-slash';
const PLATFORM_ID = 'telegram:-1000000000001';
const THREAD_ID = 'telegram:-1000000000001:388';

function now(): string {
  return new Date().toISOString();
}

function telegramAdapter(): ChannelAdapter {
  let setupConfig: ChannelSetup | null = null;
  return {
    name: 'telegram-test',
    channelType: 'telegram',
    supportsThreads: true,
    async setup(config: ChannelSetup) {
      setupConfig = config;
    },
    async teardown() {
      setupConfig = null;
    },
    isConnected() {
      return setupConfig !== null;
    },
    async deliver(_platformId: string, _threadId: string | null, _message: OutboundMessage) {
      return undefined;
    },
    async setTyping() {},
  };
}

function seedTelegramBookTopic(): void {
  createAgentGroup({
    id: AGENT_GROUP_ID,
    name: 'QA Book Skill Slash',
    folder: AGENT_GROUP_ID,
    created_at: now(),
  });
  createMessagingGroup({
    id: MESSAGING_GROUP_ID,
    channel_type: 'telegram',
    platform_id: PLATFORM_ID,
    name: 'QA Book: simulated Telegram topic',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroupAgent({
    id: 'mga-telegram-skill-slash',
    messaging_group_id: MESSAGING_GROUP_ID,
    agent_group_id: AGENT_GROUP_ID,
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
}

function telegramMessage(id: string, text: string) {
  return {
    channelType: 'telegram',
    platformId: PLATFORM_ID,
    threadId: THREAD_ID,
    message: {
      id,
      kind: 'chat-sdk' as const,
      content: JSON.stringify({
        sender: 'Reader',
        senderId: 'telegram:reader',
        text,
      }),
      timestamp: now(),
    },
  };
}

describe('Telegram simulated inbound for /word and /ask', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    const { initChannelAdapters, registerChannelAdapter } = await import('../shared/channels/channel-registry.js');
    registerChannelAdapter('telegram-skill-slash-test', {
      factory: () => telegramAdapter(),
    });
    await initChannelAdapters((_adapter) => ({
      conversations: [],
      onInbound: () => {},
      onInboundEvent: () => {},
      onMetadata: () => {},
      onAction: () => 'acknowledge',
    }));

    seedTelegramBookTopic();
  });

  afterEach(async () => {
    const { teardownChannelAdapters } = await import('../shared/channels/channel-registry.js');
    await teardownChannelAdapters();
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('routes /word and /ask through Telegram topic injection without host command filtering', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as ReturnType<typeof vi.fn>).mockClear();

    await routeInbound(telegramMessage('tg-word-1', '/word slump property market'));
    await routeInbound(telegramMessage('tg-ask-1', '/ask'));

    const session = findSession(MESSAGING_GROUP_ID, THREAD_ID);
    expect(session).toBeDefined();

    const db = new Database(inboundDbPath(AGENT_GROUP_ID, session!.id), { readonly: true });
    const rows = db
      .prepare('SELECT id, channel_type, platform_id, thread_id, content FROM messages_in ORDER BY seq')
      .all() as Array<{
      id: string;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      content: string;
    }>;
    db.close();

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => JSON.parse(row.content).text)).toEqual(['/word slump property market', '/ask']);
    expect(rows.every((row) => row.channel_type === 'telegram')).toBe(true);
    expect(rows.every((row) => row.platform_id === PLATFORM_ID)).toBe(true);
    expect(rows.every((row) => row.thread_id === THREAD_ID)).toBe(true);
    expect(rows.map((row) => row.id)).toEqual([`tg-word-1:${AGENT_GROUP_ID}`, `tg-ask-1:${AGENT_GROUP_ID}`]);
    expect(wakeContainer).toHaveBeenCalledTimes(2);
  });
});
