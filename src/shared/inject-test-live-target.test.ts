import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LIVE_TEST_LOGICAL_CHANNEL_ID,
  isReplyToInjectedInbound,
  replyAddressForInjectTest,
  resolveLiveTestReceiver,
  injectAcknowledgementTimeoutMs,
  hasInjectReplyPayload,
} from './inject-test-live-target.js';

const databases: Database.Database[] = [];

describe('injected image reply evidence', () => {
  it('accepts a captionless reply only with verified non-empty file bytes', () => {
    expect(hasInjectReplyPayload('', [1098559])).toBe(true);
    expect(hasInjectReplyPayload('   ', [])).toBe(false);
    expect(hasInjectReplyPayload('', [0])).toBe(false);
    expect(hasInjectReplyPayload('normal text', [])).toBe(true);
  });
  it('allows the observed 19-second cold start without exceeding the run budget', () => {
    expect(injectAcknowledgementTimeoutMs(300_000)).toBeGreaterThan(19_000);
    expect(injectAcknowledgementTimeoutMs(20_000)).toBeLessThanOrEqual(20_000);
    expect(injectAcknowledgementTimeoutMs(300_000)).toBeLessThanOrEqual(60_000);
  });
});

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function createDb(): Database.Database {
  const db = new Database(':memory:');
  databases.push(db);
  db.exec(`
    CREATE TABLE agent_groups (id TEXT PRIMARY KEY, archived_at TEXT);
    CREATE TABLE logical_channels (id TEXT PRIMARY KEY, name TEXT, agent_group_id TEXT);
    CREATE TABLE logical_channel_bindings (
      id TEXT PRIMARY KEY,
      logical_channel_id TEXT,
      channel_type TEXT,
      platform_id TEXT,
      thread_id TEXT,
      role TEXT
    );
  `);
  return db;
}

function seedReceiver(
  db: Database.Database,
  overrides: Partial<{
    archivedAt: string | null;
    channelType: string;
    platformId: string;
    threadId: string | null;
  }> = {},
): void {
  const archivedAt = overrides.archivedAt ?? null;
  const channelType = overrides.channelType ?? 'telegram';
  const platformId = overrides.platformId ?? 'telegram:-1000000000001';
  const threadId = overrides.threadId === undefined ? 'telegram:-1000000000001:9284' : overrides.threadId;
  db.prepare('INSERT INTO agent_groups (id, archived_at) VALUES (?, ?)').run('qa_generic_test_channel', archivedAt);
  db.prepare('INSERT INTO logical_channels (id, name, agent_group_id) VALUES (?, ?, ?)').run(
    LIVE_TEST_LOGICAL_CHANNEL_ID,
    'QA: Test Channel',
    'qa_generic_test_channel',
  );
  db.prepare(
    `INSERT INTO logical_channel_bindings
       (id, logical_channel_id, channel_type, platform_id, thread_id, role)
     VALUES (?, ?, ?, ?, ?, 'primary')`,
  ).run('binding-test', LIVE_TEST_LOGICAL_CHANNEL_ID, channelType, platformId, threadId);
}

describe('live inject-test receiver', () => {
  it('resolves the configured Telegram topic, not an arbitrary endpoint argument', () => {
    const db = createDb();
    seedReceiver(db);

    expect(resolveLiveTestReceiver(db)).toEqual({
      logicalChannelId: LIVE_TEST_LOGICAL_CHANNEL_ID,
      logicalChannelName: 'QA: Test Channel',
      agentGroupId: 'qa_generic_test_channel',
      address: {
        channelType: 'telegram',
        platformId: 'telegram:-1000000000001',
        threadId: 'telegram:-1000000000001:9284',
      },
    });
  });

  it.each([
    ['missing', undefined],
    ['archived', { archivedAt: '2026-09-05T00:00:00.000Z' }],
    ['non-Telegram', { channelType: 'cli' }],
    ['topic-less', { threadId: null }],
  ] as const)('fails closed when the receiver is %s', (_label, overrides) => {
    const db = createDb();
    if (overrides) seedReceiver(db, overrides);

    expect(() => resolveLiveTestReceiver(db)).toThrow(/live test receiver/);
  });

  it('correlates only the raw inbound id or its router fan-out projection', () => {
    expect(isReplyToInjectedInbound('cli-1', 'cli-1')).toBe(true);
    expect(isReplyToInjectedInbound('cli-1:qa_agent', 'cli-1')).toBe(true);
    expect(isReplyToInjectedInbound('cli-10:qa_agent', 'cli-1')).toBe(false);
    expect(isReplyToInjectedInbound(null, 'cli-1')).toBe(false);
  });

  it('never lets live mode reuse the business channel or an internal capture', () => {
    const db = createDb();
    seedReceiver(db);
    const receiver = resolveLiveTestReceiver(db);
    const capture = { channelType: 'nanoclaw-test-capture', platformId: 'inject-test:token', threadId: null };

    expect(replyAddressForInjectTest(false, capture, receiver)).toEqual(capture);
    expect(replyAddressForInjectTest(true, capture, receiver)).toEqual(receiver.address);
    expect(() => replyAddressForInjectTest(true, capture, null)).toThrow('requires a resolved test receiver');
  });
});
