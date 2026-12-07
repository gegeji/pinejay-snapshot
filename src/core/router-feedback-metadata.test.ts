import Database from 'better-sqlite3';
import fs from 'fs';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../shared/db/index.js';
import { applyMigrations as applyFeedMigrations } from '../extensions/feeds/migrations/index.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';
import { recordObserved } from '../shared/db/inbound-journal.js';
import { inboundTextCopyForSessionMessage } from '../shared/db/inbound-text-copies.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

const undoMock = vi.fn().mockResolvedValue({ undone_rule_ids: [], message: 'should-not-be-called' });
vi.mock('../extensions/feedback/undo.js', () => ({
  undoMostRecentAutoRule: undoMock,
}));

let feedDbHandle: Database.Database | null = null;
vi.mock('../extensions/feeds/db.js', () => ({
  getFeedDb: () => {
    if (!feedDbHandle) throw new Error('feedDb not initialized in test setup');
    return feedDbHandle;
  },
  openFeedDb: () => {
    if (!feedDbHandle) throw new Error('feedDb not initialized in test setup');
    return feedDbHandle;
  },
  closeFeedDb: vi.fn(),
  shutdownFeedDb: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-router-feedback-metadata' };
});

const TEST_DIR = '/tmp/nanoclaw-test-router-feedback-metadata';

function now(): string {
  return new Date().toISOString();
}

describe('router feedback_alpha metadata propagation', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    feedDbHandle = new Database(':memory:');
    applyFeedMigrations(feedDbHandle);

    undoMock.mockClear();
  });

  afterEach(() => {
    closeDb();
    feedDbHandle?.close();
    feedDbHandle = null;
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it.each(['以后忽略 Gurobi', '什么是形式化？\n请解释简报里的这个概念。'])(
    'preserves the digest reply through routing and model formatting: %s',
    async (replyText) => {
      const { resolveBackendSession, inboundDbPath, outboundDbPath } = await import('./session/session-manager.js');
      const { routeInbound, installRouterExtensions } = await import('./router.js');
      const { feedsRouterExtensionContribution } = await import('../extensions/feeds/router-interceptors.js');
      installRouterExtensions({
        interceptors: feedsRouterExtensionContribution.interceptors!.map((entry) => ({
          ...entry,
          branches: entry.branches ?? ['reply-target'],
          componentId: 'feeds',
        })),
      });
      const { wakeContainer } = await import('./container/container-runner.js');
      (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

      feedDbHandle!.exec(`
      INSERT INTO feed_sources (id, kind, identifier, added_at) VALUES (1, 'rss', 'https://example.test/feed', '2026-05-01T00:00:00Z');
      INSERT INTO feed_briefings (id, briefing_date, sent_at, channel_msg_ref, content_md, item_count, exploration_count, silent)
        VALUES (7, '2026-05-15', datetime('now'), '1000000001:30', '# Feed Digest', 2, 0, 0);
      INSERT INTO feed_items (id, source_id, external_id, body, fetched_at, status)
        VALUES (101, 1, 'ext-101', 'item one', datetime('now'), 'briefed'),
               (102, 1, 'ext-102', 'item two', datetime('now'), 'briefed');
      INSERT INTO feed_scores (item_id, score, in_pool, model_used, tier, scored_at, briefing_id)
        VALUES (101, 0.9, 1, 'm', 1, datetime('now'), 7),
               (102, 0.8, 1, 'm', 1, datetime('now'), 7);
      INSERT INTO feed_briefing_items (briefing_id, ordinal, item_id, snapshot_json)
        VALUES (7, 1, 101, '{}'), (7, 2, 102, '{}');
    `);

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

      const { session: feedSession } = resolveBackendSession('feed_intel');
      const outDb = new Database(outboundDbPath('feed_intel', feedSession.id));
      outDb
        .prepare(
          `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES ('feed-digest-out', 1, datetime('now'), 'chat', 'telegram:1000000001', 'telegram', NULL, ?)`,
        )
        .run(JSON.stringify({ text: '# Feed Digest' }));
      outDb.close();
      const inDb = new Database(inboundDbPath('feed_intel', feedSession.id));
      inDb
        .prepare(
          `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES ('feed-digest-out', '1000000001:30', 'delivered', datetime('now'))`,
        )
        .run();
      inDb.close();

      await routeInbound({
        channelType: 'telegram',
        platformId: 'telegram:1000000001',
        threadId: null,
        message: {
          id: 'reply-feedback-alpha-1',
          kind: 'chat-sdk',
          content: JSON.stringify({
            sender: 'Example User',
            senderId: 'telegram:1000000001',
            text: replyText,
            replyTo: { id: '1000000001:30', sender: 'Claw', text: '# Feed Digest' },
          }),
          timestamp: now(),
        },
      });

      expect(undoMock).not.toHaveBeenCalled();

      expect(wakeContainer).toHaveBeenCalledTimes(1);

      const verifyIn = new Database(inboundDbPath('feed_intel', feedSession.id));
      const rows = verifyIn
        .prepare("SELECT * FROM messages_in WHERE id LIKE 'reply-feedback-alpha-1%'")
        .all() as Array<{ id: string; kind: string; content: string }>;
      verifyIn.close();
      expect(rows).toHaveLength(1);
      const row = rows[0];

      expect(row.kind).toBe('task');

      const payload = JSON.parse(row.content) as Record<string, unknown>;
      expect(payload.kind).toBe('feedback_alpha');
      expect(payload.raw_text).toBe(replyText);
      expect(payload.original_item_ids).toEqual([101, 102]);
      expect(payload.digest_briefing_id).toBe(7);
      expect(payload.original_message_id).toBe('1000000001:30');
      expect(payload.channel).toBe('telegram');

      const modelInput = execFileSync(
        'bun',
        [
          '-e',
          'import { formatMessages } from "./container/agent-runner/src/core/formatter.ts"; ' +
            'console.log(formatMessages(JSON.parse(await Bun.stdin.text())));',
        ],
        { input: JSON.stringify(rows), encoding: 'utf8' },
      );
      expect(modelInput).toContain(JSON.stringify(replyText));
      expect(JSON.parse(modelInput.split('Feedback payload:\n')[1])).toEqual({
        raw_text: replyText,
        original_item_ids: [101, 102],
        digest_briefing_id: 7,
        original_message_id: '1000000001:30',
        channel: 'telegram',
        user_id: 'telegram:1000000001',
      });
    },
  );

  it.each(['healthy', 'missing', 'corrupt', 'permission'] as const)(
    'routes replies past a %s unrelated session store without hiding real faults',
    async (storeState) => {
      const { resolveBackendSession, inboundDbPath, outboundDbPath } = await import('./session/session-manager.js');
      const { routeInbound, reconcileReplyTargetStoreFailures } = await import('./router.js');
      const { getRuntimeEvents, recordRuntimeEvent } = await import('../shared/db/runtime-events.js');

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

      createAgentGroup({ id: 'stale', name: 'Stale', folder: 'stale', created_at: now() });
      const { session: stale } = resolveBackendSession('stale');
      const stalePath = inboundDbPath('stale', stale.id);
      if (storeState === 'missing') fs.unlinkSync(stalePath);
      if (storeState === 'corrupt') fs.writeFileSync(stalePath, 'invalid SQLite file');
      const originalStat = fs.statSync;
      const statSpy =
        storeState === 'permission'
          ? vi.spyOn(fs, 'statSync').mockImplementation(((path: fs.PathLike, ...args: unknown[]) => {
              if (path === stalePath) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
              return (originalStat as Function)(path, ...args);
            }) as typeof fs.statSync)
          : undefined;
      if (storeState !== 'healthy') {
        recordRuntimeEvent({
          severity: 'warn',
          summary: 'Reply-target lookup failed to open session inbound.db',
          sessionId: stale.id,
          detail: {
            kind: 'observability.snapshot-parse-error',
            source: 'inbound',
            error: 'Cannot open database because the directory does not exist',
          },
        });
        reconcileReplyTargetStoreFailures();
        expect(
          getRuntimeEvents({ sessionId: stale.id, kinds: ['observability.snapshot-source-checked'], limit: 5 }),
        ).toHaveLength(storeState === 'missing' ? 1 : 0);
      }

      const { session: feedSession } = resolveBackendSession('feed_intel');
      const outDb = new Database(outboundDbPath('feed_intel', feedSession.id));
      outDb
        .prepare(
          `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, thread_id, content)
         VALUES ('ack-out', 1, datetime('now'), 'chat', 'telegram:1000000001', 'telegram', NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'ack' }));
      outDb.close();
      const inDb = new Database(inboundDbPath('feed_intel', feedSession.id));
      inDb
        .prepare(
          `INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at)
         VALUES ('ack-out', '1000000001:99', 'delivered', datetime('now'))`,
        )
        .run();
      inDb.close();

      const thanks = {
        channelType: 'telegram',
        platformId: 'telegram:1000000001',
        threadId: null,
        message: {
          id: 'reply-not-a-digest-1',
          kind: 'chat-sdk',
          content: JSON.stringify({
            sender: 'Example User',
            senderId: 'telegram:1000000001',
            text: 'thanks',
            replyTo: { id: '1000000001:99', sender: 'Claw', text: 'ack' },
          }),
          timestamp: now(),
        },
      } as const;
      recordObserved(thanks);
      await routeInbound(thanks);

      const verifyIn = new Database(inboundDbPath('feed_intel', feedSession.id));
      const rows = verifyIn
        .prepare("SELECT id, kind, content FROM messages_in WHERE id LIKE 'reply-not-a-digest-1%'")
        .all() as Array<{ id: string; kind: string; content: string }>;
      verifyIn.close();

      expect(rows).toHaveLength(1);
      expect(inboundTextCopyForSessionMessage(feedSession.id, rows[0].id)).toMatchObject({
        text: 'thanks',
        senderUserId: 'telegram:1000000001',
      });
      expect(rows[0].kind).toBe('chat-sdk');
      const faults = getRuntimeEvents({
        sessionId: stale.id,
        kinds: ['observability.snapshot-parse-error'],
        limit: 10,
      });
      expect(faults).toHaveLength(storeState === 'healthy' ? 0 : storeState === 'missing' ? 1 : 2);
      if (storeState === 'missing') expect(fs.existsSync(stalePath)).toBe(false);
      statSpy?.mockRestore();
    },
  );
});
