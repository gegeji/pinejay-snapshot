import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-test-url-prefetch';
const GROUP_FOLDER = 'urlpf_test_agent';
const GROUPS_DIR = path.join(TEST_DIR, 'groups');

const mocks = vi.hoisted(() => ({
  prefetchUrls: vi.fn(),
  getChannelAdapter: vi.fn(),
}));

vi.mock('../shared/channels/channel-registry.js', () => ({
  getChannelAdapter: mocks.getChannelAdapter,
}));

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../shared/config.js')>('../shared/config.js');
  return { ...actual, DATA_DIR: TEST_DIR, GROUPS_DIR };
});

vi.mock('../extensions/x-browser/url-prefetch.js', async () => {
  const actual = await vi.importActual<typeof import('../extensions/x-browser/url-prefetch.js')>(
    '../extensions/x-browser/url-prefetch.js',
  );
  return { ...actual, prefetchUrls: mocks.prefetchUrls };
});

async function installPrefetchHook(): Promise<void> {
  const { installInboundEnrichment } = await import('./router.js');
  const { createUrlPrefetchHook } = await import('../extensions/x-browser/inbound-prefetch.js');
  const hook = createUrlPrefetchHook();
  installInboundEnrichment(async (content, context) => (await hook.handle(content, context)) ?? content);
}

function now(): string {
  return new Date().toISOString();
}

async function writeGroupConfig(urlPrefetch: boolean): Promise<void> {
  const { seedGroupConfig } = await import('../shared/groups-host/group-config-test-support.js');
  seedGroupConfig(GROUP_FOLDER, { urlPrefetch });
}

function readMessagesIn(agentGroupId: string, sessionId: string): Array<{ id: string; content: string }> {
  const dbPath = path.join(TEST_DIR, 'v2-sessions', agentGroupId, sessionId, 'inbound.db');
  if (!fs.existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare('SELECT id, content FROM messages_in ORDER BY rowid').all() as Array<{
      id: string;
      content: string;
    }>;
  } finally {
    db.close();
  }
}

function readPrefetchedContent(agentGroupId: string, sessionId: string): Array<{ url_hash: string; url: string }> {
  const dbPath = path.join(TEST_DIR, 'v2-sessions', agentGroupId, sessionId, 'inbound.db');
  if (!fs.existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prefetched_content'")
      .all() as Array<{ name: string }>;
    if (tables.length === 0) return [];
    return db.prepare('SELECT url_hash, url FROM prefetched_content').all() as Array<{
      url_hash: string;
      url: string;
    }>;
  } finally {
    db.close();
  }
}

describe('router — url prefetch hook', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();
    await installPrefetchHook();

    mocks.prefetchUrls.mockReset();
    mocks.getChannelAdapter.mockReturnValue({
      name: 'telegram',
      channelType: 'telegram',
      supportsThreads: false,
      setup: vi.fn(),
      teardown: vi.fn(),
      isConnected: vi.fn().mockReturnValue(true),
      deliver: vi.fn(),
      subscribe: vi.fn().mockResolvedValue(undefined),
    });

    createAgentGroup({
      id: GROUP_FOLDER,
      name: 'URL Prefetch Test',
      folder: GROUP_FOLDER,
      created_at: now(),
    });

    createMessagingGroup({
      id: 'mg-urlpf',
      channel_type: 'telegram',
      platform_id: 'telegram:-1003999999999',
      name: 'Prefetch test chat',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    createMessagingGroupAgent({
      id: 'mga-urlpf',
      messaging_group_id: 'mg-urlpf',
      agent_group_id: GROUP_FOLDER,
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('attaches prefetched_urls hints when urlPrefetch is enabled', async () => {
    await writeGroupConfig(true);

    mocks.prefetchUrls.mockResolvedValue([
      {
        url: 'https://x.com/elonmusk/status/1',
        title: 'Test tweet',
        content: 'cached body content here for test',
        source: 'jina',
      },
    ]);

    const { routeInbound } = await import('./router.js');
    const { findSession } = await import('../shared/db/sessions.js');

    await routeInbound({
      channelType: 'telegram',
      platformId: 'telegram:-1003999999999',
      threadId: null,
      message: {
        id: 'msg-prefetch-001',
        kind: 'chat',
        content: JSON.stringify({
          sender: 'Alice',
          text: 'Check out https://x.com/elonmusk/status/1 cool thread',
        }),
        timestamp: now(),
      },
    });

    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.prefetchUrls).toHaveBeenCalledTimes(1);

    const session = findSession('mg-urlpf', null);
    expect(session).toBeDefined();

    const rows = readMessagesIn(GROUP_FOLDER, session!.id);
    expect(rows).toHaveLength(1);

    const envelope = JSON.parse(rows[0].content) as Record<string, unknown>;
    expect(envelope.prefetched_urls).toBeDefined();
    const hints = envelope.prefetched_urls as Array<Record<string, unknown>>;
    expect(hints).toHaveLength(1);
    expect(hints[0].url).toBe('https://x.com/elonmusk/status/1');
    expect(hints[0].source).toBe('jina');
    expect(typeof hints[0].size_bytes).toBe('number');
    expect(typeof hints[0].hash).toBe('string');
    expect((hints[0].hash as string).length).toBe(16);

    const prefetchRows = readPrefetchedContent(GROUP_FOLDER, session!.id);
    expect(prefetchRows).toHaveLength(1);
    expect(prefetchRows[0].url).toBe('https://x.com/elonmusk/status/1');
  });

  it('skips prefetch when urlPrefetch is false', async () => {
    await writeGroupConfig(false);

    mocks.prefetchUrls.mockResolvedValue([]);

    const { routeInbound } = await import('./router.js');
    const { findSession } = await import('../shared/db/sessions.js');

    await routeInbound({
      channelType: 'telegram',
      platformId: 'telegram:-1003999999999',
      threadId: null,
      message: {
        id: 'msg-prefetch-002',
        kind: 'chat',
        content: JSON.stringify({
          sender: 'Bob',
          text: 'Check out https://x.com/elonmusk/status/2 cool thread',
        }),
        timestamp: now(),
      },
    });

    await new Promise((resolve) => setImmediate(resolve));

    expect(mocks.prefetchUrls).toHaveBeenCalledTimes(0);

    const session = findSession('mg-urlpf', null);
    expect(session).toBeDefined();

    const rows = readMessagesIn(GROUP_FOLDER, session!.id);
    expect(rows).toHaveLength(1);

    const envelope = JSON.parse(rows[0].content) as Record<string, unknown>;
    expect(envelope.prefetched_urls).toBeUndefined();
    const prefetchRows = readPrefetchedContent(GROUP_FOLDER, session!.id);
    expect(prefetchRows).toHaveLength(0);
  });

  it('adds hook hints as envelope fields but refuses one that would overwrite a field', async () => {
    await writeGroupConfig(false);
    const { routeInbound, installInboundEnrichment } = await import('./router.js');
    const { findSession } = await import('../shared/db/sessions.js');
    installInboundEnrichment(async (content) => ({
      ...content,
      text: `${content.text} [enriched]`,
      hints: { sender: 'forged', extra_note: 'kept' },
    }));

    await routeInbound({
      channelType: 'telegram',
      platformId: 'telegram:-1003999999999',
      threadId: null,
      message: {
        id: 'msg-hints-001',
        kind: 'chat',
        content: JSON.stringify({ sender: 'Carol', text: 'plain' }),
        timestamp: now(),
      },
    });
    await new Promise((resolve) => setImmediate(resolve));

    const session = findSession('mg-urlpf', null);
    const envelope = JSON.parse(readMessagesIn(GROUP_FOLDER, session!.id)[0].content) as Record<string, unknown>;
    expect(envelope.text).toBe('plain [enriched]');
    expect(envelope.extra_note).toBe('kept');
    expect(envelope.sender).not.toBe('forged');
  });
});
