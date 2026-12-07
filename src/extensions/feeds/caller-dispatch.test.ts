import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-feed-caller';

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../shared/log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-feed-caller', GROUPS_DIR: '/tmp/nanoclaw-test-feed-caller/groups' };
});

const feedDbHolder = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock('./db.js', async () => {
  const actual = await vi.importActual<typeof import('./db.js')>('./db.js');
  return {
    ...actual,
    getFeedDb: () => {
      if (!feedDbHolder.db) throw new Error('feed.db not open');
      return feedDbHolder.db;
    },
  };
});

vi.mock('./telegraph.js', async () => {
  const actual = await vi.importActual<typeof import('./telegraph.js')>('./telegraph.js');
  return { ...actual, publishDigestPage: vi.fn(async () => null) };
});

import { builtInHostRegistrations } from '../../core/extension-runtime/built-in-registrations.js';
import { installHostExtensionEventSink } from '../../core/extension-runtime/compose.js';
import { publishDeliveryActionContributions } from '../../core/extension-runtime/hooks/delivery-actions.js';
import { composeDeliveryPolicy } from '../../core/extension-runtime/hooks/delivery-policies.js';
import { installHostCapabilities } from '../../core/extension-runtime/delegated-capabilities.js';
import { requestWake } from '../../core/container/request-wake.js';
import { deliverSessionMessages, setDeliveryAdapter } from '../../core/delivery/delivery.js';
import {
  outboundDbPath,
  inboundDbPath,
  resolveBackendSession,
  resolveLogicalChannelSession,
  resolveSession,
  writeSessionMessage,
} from '../../core/session/session-manager.js';
import { createCredentialProxyHandler } from '../../shared/credentials/credential-proxy.js';
import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../../shared/db/index.js';
import { createLogicalChannel, createLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { getDeliveryStates } from '../../shared/db/session-db.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { createHostCapabilities, sessionWake } from '../../shared/extension-host/host-capabilities.js';
import type { Session } from '../../shared/types.js';
import { insertEmailItems } from '../email/queries.js';
import { openFeedDb, closeFeedDb } from './db.js';
import { insertSource, upsertItems } from './queries.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const FEED_CHANNEL = { channelType: 'feed-test-channel', platformId: 'feed-test:reader-topic' };
const FAMILY_CHANNEL = { channelType: 'feed-test-channel', platformId: 'feed-test:family' };

installHostExtensionEventSink((event) => recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]));
const deliveryPolicy = composeDeliveryPolicy(builtInHostRegistrations, { recordRuntimeEvent });
publishDeliveryActionContributions(builtInHostRegistrations.deliveryActions, builtInHostRegistrations.disabled);

const now = () => new Date().toISOString();

function seedGroupsAndChannels(): void {
  for (const id of ['feed_intel', 'family_chat']) createAgentGroup({ id, name: id, folder: id, created_at: now() });
  createMessagingGroup({
    id: 'mg-feed',
    channel_type: FEED_CHANNEL.channelType,
    platform_id: FEED_CHANNEL.platformId,
    name: 'Feed',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-family',
    channel_type: FAMILY_CHANNEL.channelType,
    platform_id: FAMILY_CHANNEL.platformId,
    name: 'Family',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  createLogicalChannel({ id: 'feed', name: 'Feed', kind: 'front', agent_group_id: 'feed_intel', created_at: now() });
  createLogicalChannelBinding({
    id: 'lcb-feed',
    logical_channel_id: 'feed',
    channel_type: FEED_CHANNEL.channelType,
    platform_id: FEED_CHANNEL.platformId,
    thread_id: null,
    role: 'primary',
    created_at: now(),
  });
}

function insertSystemAction(session: Session, id: string, action: string, payload: Record<string, unknown>): void {
  const db = new Database(outboundDbPath(session.agent_group_id, session.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
     VALUES (?, datetime('now'), 'system', NULL, NULL, ?)`,
  ).run(id, JSON.stringify({ action, ...payload }));
  db.close();
}

function insertReaderMessage(session: Session, userId: string, text: string): void {
  writeSessionMessage(session.agent_group_id, session.id, {
    id: `in-${userId}-${text.length}`,
    kind: 'chat',
    timestamp: now(),
    platformId: FEED_CHANNEL.platformId,
    channelType: FEED_CHANNEL.channelType,
    threadId: null,
    content: JSON.stringify({ text, sender: { user_id: userId } }),
  });
}

function deliveryState(session: Session, id: string) {
  const db = new Database(inboundDbPath(session.agent_group_id, session.id));
  try {
    return getDeliveryStates(db).get(id);
  } finally {
    db.close();
  }
}

function cancelEvents(): Array<Record<string, unknown>> {
  return (
    getDb()
      .prepare(`SELECT detail_json FROM runtime_events WHERE kind = 'delivery.permanent-cancelled'`)
      .all() as Array<{
      detail_json: string;
    }>
  ).map((row) => JSON.parse(row.detail_json) as Record<string, unknown>);
}

function seedPendingItem(external: string): number {
  const db = feedDbHolder.db!;
  const sourceId = insertSource(db, { kind: 'rss', identifier: `source-${external}` });
  upsertItems(db, sourceId, [{ external_id: external, body: `Body ${external}`, fetched_at: now() }]);
  return (db.prepare('SELECT id FROM feed_items WHERE external_id = ?').get(external) as { id: number }).id;
}

const score = (itemId: number) => ({
  item_id: itemId,
  score: 9,
  in_pool: true,
  recommendation: 'read',
  reason: 'useful',
  model_used: 'test-model',
  tier: 1,
});

const briefing = (itemId: number) => ({
  briefing_date: new Date().toISOString().slice(0, 10),
  items: [{ item_id: itemId, group: '模型', headline: '头条', summary: '摘要。', paragraph: '展开。' }],
  exploration_count: 0,
});

const sent: Array<{ channelType: string; platformId: string; content: string }> = [];

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  installHostCapabilities(createHostCapabilities({ wake: sessionWake(requestWake) }));
  feedDbHolder.db = openFeedDb(path.join(TEST_DIR, 'feed.db'));
  seedGroupsAndChannels();
  sent.length = 0;
  setDeliveryAdapter({
    deliver: async (channelType, platformId, _threadId, _kind, content) => {
      sent.push({ channelType, platformId, content });
      return `platform-${sent.length}`;
    },
  });
});

afterEach(() => {
  setDeliveryAdapter(null);
  if (feedDbHolder.db) closeFeedDb(feedDbHolder.db);
  feedDbHolder.db = null;
  closeDb();
});

describe('Feed system actions through delivery', () => {
  it('scores and sends the daily briefing from the Feed agent to the feed channel', async () => {
    const { session } = resolveBackendSession('feed_intel');
    const itemId = seedPendingItem('normal');

    insertSystemAction(session, 'out-score', 'write_feed_score', score(itemId));
    await deliverSessionMessages(session, deliveryPolicy);
    expect(deliveryState(session, 'out-score')).toMatchObject({ status: 'delivered' });
    expect(feedDbHolder.db!.prepare('SELECT status FROM feed_items WHERE id = ?').get(itemId)).toEqual({
      status: 'scored',
    });

    insertSystemAction(session, 'out-briefing', 'emit_daily_briefing', briefing(itemId));
    await deliverSessionMessages(session, deliveryPolicy);
    await deliverSessionMessages(session, deliveryPolicy);

    expect(deliveryState(session, 'out-briefing')).toMatchObject({ status: 'delivered' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject(FEED_CHANNEL);
    expect(JSON.parse(sent[0].content).text).toContain('头条');
    expect(feedDbHolder.db!.prepare('SELECT status FROM feed_items WHERE id = ?').get(itemId)).toEqual({
      status: 'briefed',
    });
    expect(
      getDb()
        .prepare(
          `SELECT agent_group_id FROM agent_destinations WHERE target_type = 'channel' AND target_id = 'mg-feed'`,
        )
        .all(),
    ).toEqual([{ agent_group_id: 'feed_intel' }]);
    expect(cancelEvents()).toEqual([]);
  });

  it('cancels every Feed action from another group once, with a runtime event, and changes nothing', async () => {
    const { session } = resolveSession('family_chat', 'mg-family', null, 'shared');
    insertReaderMessage(session, 'telegram:family-member', '以后少推模型发布');
    const itemId = seedPendingItem('forged');
    const actions: Array<[string, Record<string, unknown>]> = [
      ['write_feed_score', score(itemId)],
      ['emit_daily_briefing', briefing(itemId)],
      ['record_silent_briefing', { briefing_date: '2026-05-08', reason: 'no_new_value' }],
      ['record_feedback', { source: 'alpha', kind: 'negative', channel: 'telegram', user_id: 'telegram:1' }],
      ['set_feed_preference', { scope: 'topic', object: '模型发布', choice: 'stop' }],
      ['evaluate_feed_item', { briefing_id: 1, ordinal: 1, reason: 'useful' }],
    ];
    actions.forEach(([action, payload], i) => insertSystemAction(session, `forged-${i}`, action, payload));

    await deliverSessionMessages(session, deliveryPolicy);
    await deliverSessionMessages(session, deliveryPolicy);

    actions.forEach((_, i) => expect(deliveryState(session, `forged-${i}`)).toMatchObject({ status: 'cancelled' }));
    expect(sent).toEqual([]);
    const events = cancelEvents();
    expect(events.map((event) => event.action).sort()).toEqual(actions.map(([action]) => action).sort());
    for (const event of events)
      expect(event).toMatchObject({
        reason: 'feed-action-caller-unauthorized',
        errorClass: 'AuthorizationError',
        callerAgentGroupId: 'family_chat',
        attempts: 1,
      });
    const feed = feedDbHolder.db!;
    expect(feed.prepare('SELECT status FROM feed_items WHERE id = ?').get(itemId)).toEqual({ status: 'pending' });
    for (const table of ['feed_scores', 'feed_briefings', 'feedback', 'feed_preferences', 'feed_article_evaluations'])
      expect((feed.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0);
    expect(
      getDb().prepare(`SELECT COUNT(*) AS n FROM agent_destinations WHERE agent_group_id = 'family_chat'`).get(),
    ).toEqual({
      n: 0,
    });
  });

  it('applies a preference the reader stated to the Feed agent in the feed topic', async () => {
    const { session } = resolveLogicalChannelSession('feed_intel', 'feed', 'mg-feed', null);
    insertReaderMessage(session, 'telegram:reader', '以后少推模型发布');
    insertSystemAction(session, 'pref', 'set_feed_preference', { scope: 'topic', object: '模型发布', choice: 'less' });

    await deliverSessionMessages(session, deliveryPolicy);

    expect(deliveryState(session, 'pref')).toMatchObject({ status: 'delivered' });
    expect(feedDbHolder.db!.prepare('SELECT user_id, scope, object, choice FROM feed_preferences').all()).toEqual([
      { user_id: 'telegram:reader', scope: 'topic', object: '模型发布', choice: 'less' },
    ]);
  });

  it('cancels a preference or evaluation once when no reader is recorded or the request is malformed', async () => {
    const backend = resolveBackendSession('feed_intel').session;
    insertSystemAction(backend, 'no-reader', 'set_feed_preference', {
      scope: 'topic',
      object: '模型发布',
      choice: 'stop',
    });
    await deliverSessionMessages(backend, deliveryPolicy);

    const topic = resolveLogicalChannelSession('feed_intel', 'feed', 'mg-feed', null).session;
    insertReaderMessage(topic, 'telegram:reader', '第 9 条重复');
    insertSystemAction(topic, 'bad-eval', 'evaluate_feed_item', { briefing_id: 999, ordinal: 9, reason: 'repeated' });
    insertSystemAction(topic, 'bad-pref', 'set_feed_preference', { scope: 'topic', object: 'unknown', choice: 'stop' });
    await deliverSessionMessages(topic, deliveryPolicy);

    expect(deliveryState(backend, 'no-reader')).toMatchObject({ status: 'cancelled' });
    expect(deliveryState(topic, 'bad-eval')).toMatchObject({ status: 'cancelled' });
    expect(deliveryState(topic, 'bad-pref')).toMatchObject({ status: 'cancelled' });
    expect(
      cancelEvents()
        .map((event) => event.reason)
        .sort(),
    ).toEqual(['feed-reader-unidentified', 'invalid-feed-evaluation', 'invalid-feed-preference']);
    expect((feedDbHolder.db!.prepare('SELECT COUNT(*) AS n FROM feed_preferences').get() as { n: number }).n).toBe(0);
  });
});

describe('Feed and email reads on the credential-proxy port', () => {
  const identities: Record<string, { agentGroupId: string; sessionId: string }> = {
    'bearer-feed': { agentGroupId: 'feed_intel', sessionId: 'sess-feed' },
    'bearer-family': { agentGroupId: 'family_chat', sessionId: 'sess-family' },
  };
  const lookup = (bearer: string) => identities[bearer] ?? null;
  let server: http.Server | null = null;
  let base: string;

  beforeEach(async () => {
    server = http.createServer(
      createCredentialProxyHandler({
        outletRegistry: { outlets: new Map(), defaultOutletId: null } as never,
        resolveBearerIdentity: lookup,
        localHandlers: builtInHostRegistrations.containerServices.map(({ service }) => ({
          pathPrefix: service.pathPrefix,
          handler: service.createHandler({ resolveBearerIdentity: lookup }),
        })),
      }),
    );
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  function seedEmail(): number {
    insertEmailItems(feedDbHolder.db!, [
      {
        account: 'test',
        account_label: 'test',
        message_id: 'm-1',
        from_email: 'team@example.com',
        subject: 'Account confirmation',
        body: 'If you registered, confirm your email.',
        received_at: '2026-10-05T00:00:00Z',
        fetched_at: '2026-10-05T00:10:00Z',
      },
    ]);
    return (feedDbHolder.db!.prepare('SELECT id FROM email_items').get() as { id: number }).id;
  }

  const get = (pathAndQuery: string, bearer?: string) =>
    fetch(`${base}${pathAndQuery}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

  it('serves Feed items and email items to the Feed agent’s container', async () => {
    seedPendingItem('readable');
    const emailId = seedEmail();

    const pending = await get('/feed/pending?limit=10', 'bearer-feed');
    expect(pending.status).toBe(200);
    expect(
      ((await pending.json()) as { items: Array<{ external_id: string }> }).items.map((i) => i.external_id),
    ).toEqual(['readable']);

    const emails = await get(`/email/items?ids=${emailId}`, 'bearer-feed');
    expect(emails.status).toBe(200);
    expect(((await emails.json()) as { items: Array<{ id: number }> }).items.map((i) => i.id)).toEqual([emailId]);

    const viaFeed = await get(`/feed/email-items?ids=${emailId}`, 'bearer-feed');
    expect(viaFeed.status).toBe(200);
  });

  it('refuses reads without a container bearer, with an unknown one, or with another group’s', async () => {
    seedPendingItem('private');
    const emailId = seedEmail();
    for (const route of ['/feed/pending?limit=10', `/feed/email-items?ids=${emailId}`, `/email/items?ids=${emailId}`]) {
      for (const bearer of [undefined, 'bearer-unknown', 'bearer-family']) {
        const response = await get(route, bearer);
        expect(response.status, `${route} ${bearer}`).toBe(401);
        expect(JSON.stringify(await response.json())).not.toContain('private');
      }
    }
    const check = await fetch(`${base}/email/digest/check`, {
      method: 'POST',
      headers: { authorization: 'Bearer bearer-family' },
      body: '{}',
    });
    expect(check.status).toBe(401);
  });
});
