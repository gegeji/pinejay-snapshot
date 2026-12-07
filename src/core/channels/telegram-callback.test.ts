import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyMigrations } from '../../extensions/feeds/migrations/index.js';
import {
  type AuthDeps,
  type EditMessageTextArgs,
  handleTelegramCallback,
  installTelegramCallbacks,
  isClaimedTelegramCallback,
} from './telegram-callback.js';
import { recordFetchFailure } from '../../extensions/feeds/backoff.js';
import { tickFetchers } from '../../extensions/feeds/orchestrator.js';
import { createFeedRetryCallback } from '../../extensions/feeds/telegram-retry-callback.js';
import { createReadingCallback } from '../../extensions/email/reading-callback.js';
import { createEmailReaderCallback } from '../../extensions/email/telegram-reader-callback.js';
import { createGammaFeedbackCallback } from '../../extensions/feedback/telegram-callback.js';
import type { ChannelCallback } from '../../shared/contracts/channel-callback.js';

function feedCallbacks(db: Database.Database): ChannelCallback[] {
  const feedDb = () => db;
  return [
    createFeedRetryCallback({ feedDb }),
    createGammaFeedbackCallback({ feedDb }),
    createEmailReaderCallback(feedDb),
    createReadingCallback(feedDb),
  ];
}

beforeEach(() => {
  installTelegramCallbacks(feedCallbacks(new Database(':memory:')));
});

const OWNER_USER_ID = 'telegram:11111';
const MEMBER_USER_ID = 'telegram:22222';
const OUTSIDER_USER_ID = 'telegram:33333';
const DM_MG_ID = 'mg-dm-1';
const GROUP_MG_ID = 'mg-group-1';
const AGENT_GROUP_ID = 'agroup-feed-intel';

function seedFeedBriefing(db: Database.Database, briefingId: number, itemId: number): void {
  db.prepare(
    `INSERT INTO feed_briefings (id, briefing_date, sent_at, content_md, item_count, exploration_count, silent)
     VALUES (?, ?, ?, ?, 1, 0, 0)`,
  ).run(briefingId, `2026-05-14-${briefingId}`, '2026-05-14T09:00:00Z', '# digest');
  const sourceInfo = db
    .prepare(`INSERT INTO feed_sources (kind, identifier, added_at) VALUES ('rss', ?, '2026-05-14T00:00:00Z')`)
    .run(`test-${briefingId}-${itemId}`);
  const sourceId = Number(sourceInfo.lastInsertRowid);
  db.prepare(
    `INSERT INTO feed_items (id, source_id, external_id, body, fetched_at, status)
     VALUES (?, ?, ?, ?, ?, 'briefed')`,
  ).run(itemId, sourceId, `ext-${itemId}`, 'body', '2026-05-14T08:00:00Z');
  db.prepare(
    `INSERT INTO feed_scores (item_id, score, in_pool, model_used, tier, scored_at, briefing_id)
     VALUES (?, 0.9, 1, 'test-model', 1, '2026-05-14T08:30:00Z', ?)`,
  ).run(itemId, briefingId);
}

function fixtureAuthDeps(overrides: Partial<AuthDeps> = {}): AuthDeps {
  return {
    getMessagingGroupByPlatform: (channelType, platformId) => {
      if (channelType !== 'telegram') return undefined;
      if (platformId === 'telegram:7777') return { id: DM_MG_ID, is_group: 0 };
      if (platformId === 'telegram:-100200') return { id: GROUP_MG_ID, is_group: 1 };
      return undefined;
    },
    getAgentGroupIdsForMessagingGroup: (mgId) => (mgId === GROUP_MG_ID ? [AGENT_GROUP_ID] : []),
    getOwnerUserIds: () => [OWNER_USER_ID],
    canAccessAgentGroup: (userId, agentGroupId) => {
      if (agentGroupId !== AGENT_GROUP_ID) return false;
      return userId === OWNER_USER_ID || userId === MEMBER_USER_ID;
    },
    ...overrides,
  };
}

describe('Feed retry callbacks', () => {
  function fixture() {
    const db = new Database(':memory:');
    applyMigrations(db);
    const sourceId = Number(
      db
        .prepare(
          `INSERT INTO feed_sources (kind, identifier, added_at)
      VALUES ('rss', 'https://retry.test/rss', ?)`,
        )
        .run(new Date().toISOString()).lastInsertRowid,
    );
    for (let i = 0; i < 5; i++) recordFetchFailure(db, sourceId, new Error('ECONNRESET'));
    const args = {
      callback: {
        id: 'retry-query',
        from: { id: 11111 },
        data: `fr:${sourceId}`,
        message: { message_id: 99, message_thread_id: 7, chat: { id: -100200, type: 'supergroup' } },
      },
      authDeps: fixtureAuthDeps(),
      editMessageReplyMarkup: vi.fn(async () => {}),
      editMessageText: vi.fn(async (_args: EditMessageTextArgs) => {}),
      answerCallbackQuery: vi.fn(async () => {}),
      feedRetry: {
        resolveTarget: () => ({ channel_type: 'telegram', platform_id: 'telegram:-100200', thread_id: '7' }),
        tick: vi.fn<typeof tickFetchers>(),
        feedDb: () => db,
      },
    };
    return { db, sourceId, args: { ...args, callbacks: [createFeedRetryCallback(args.feedRetry)] } };
  }

  it('acknowledges acceptance before fetching and shows recovery only after the persisted success', async () => {
    const { db, sourceId, args } = fixture();
    db.prepare('UPDATE feed_state SET last_fetch_at=? WHERE source_id=?').run('2026-09-12T00:00:00.000Z', sourceId);
    args.feedRetry.tick.mockImplementation((feedDb, opts) =>
      tickFetchers(feedDb, {
        ...opts,
        networkProbe: async () => true,
        rss: async () => {
          expect(args.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: '已受理，正在重试' }));
          db.prepare("UPDATE feed_state SET last_fetch_status='ok', consecutive_fails=0 WHERE source_id=?").run(
            sourceId,
          );
          return { inserted: 0, notModified: true };
        },
      }),
    );
    try {
      await handleTelegramCallback(args);
      expect(args.editMessageText).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Feed 源已恢复'),
          reply_markup: { inline_keyboard: [] },
        }),
      );
    } finally {
      db.close();
    }
  });

  it('shows a failed attempt and a new retry button without claiming recovery', async () => {
    const { db, sourceId, args } = fixture();
    args.feedRetry.tick.mockImplementation((feedDb, opts) =>
      tickFetchers(feedDb, {
        ...opts,
        networkProbe: async () => true,
        rss: async () => {
          recordFetchFailure(db, sourceId, new Error('new TLS failure'));
          throw new Error('new TLS failure');
        },
      }),
    );
    try {
      await handleTelegramCallback(args);
      expect(args.editMessageText).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('new TLS failure'),
          reply_markup: { inline_keyboard: [[expect.objectContaining({ text: '立即重试' })]] },
        }),
      );
      expect(args.editMessageText.mock.calls[0]?.[0]).not.toMatchObject({ text: expect.stringContaining('已恢复') });
    } finally {
      db.close();
    }
  });

  it.each([22222, 33333])('does not let a member or outsider retry global sources (%s)', async (sender) => {
    const { db, args } = fixture();
    args.callback.from.id = sender;
    try {
      await handleTelegramCallback(args);
      expect(args.feedRetry.tick).not.toHaveBeenCalled();
      expect(args.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 只有所有者可以重试' }));
    } finally {
      db.close();
    }
  });

  it('rejects an owner tap from a different Telegram topic', async () => {
    const { db, args } = fixture();
    args.callback.message.message_thread_id = 8;
    try {
      await handleTelegramCallback(args);
      expect(args.feedRetry.tick).not.toHaveBeenCalled();
      expect(args.editMessageText).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('accepts the full SDK thread id stored in the real Feed binding', async () => {
    const { db, args } = fixture();
    args.feedRetry.resolveTarget = () => ({
      channel_type: 'telegram',
      platform_id: 'telegram:-100200',
      thread_id: 'telegram:-100200:7',
    });
    args.feedRetry.tick.mockResolvedValue('busy');
    try {
      await handleTelegramCallback(args);
      expect(args.feedRetry.tick).toHaveBeenCalledOnce();
      expect(args.answerCallbackQuery).toHaveBeenCalledWith(
        expect.objectContaining({ text: '正在抓取，请勿重复点击' }),
      );
    } finally {
      db.close();
    }
  });

  it.each(['unavailable', 'busy', 'offline', 'disabled', 'ok'] as const)(
    'reports %s without rewriting the original alert',
    async (result) => {
      const { db, args } = fixture();
      args.feedRetry.tick.mockResolvedValue(result);
      try {
        await handleTelegramCallback(args);
        expect(args.answerCallbackQuery).toHaveBeenCalledOnce();
        expect(args.editMessageText).not.toHaveBeenCalled();
      } finally {
        db.close();
      }
    },
  );
});

describe('handleTelegramCallback', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    applyMigrations(db);
    seedFeedBriefing(db, 7, 42);
  });

  it('owner DM tap: INSERT row, edit ✓ 已记录, no rejection toast', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:negative_source:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    const row = db.prepare(`SELECT * FROM feedback`).get() as Record<string, unknown>;
    expect(row.source).toBe('gamma');
    expect(row.kind).toBe('negative');
    expect(JSON.parse(row.item_ids as string)).toEqual([42]);
    expect(row.digest_briefing_id).toBe(7);
    expect(row.user_id).toBe('telegram:11111');
    expect(editApi).toHaveBeenCalledWith(
      expect.objectContaining({
        reply_markup: expect.objectContaining({
          inline_keyboard: [[expect.objectContaining({ text: '✓ 已记录' })]],
        }),
      }),
    );
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('✓ 已记录') }));
  });

  it('5a + 5b: rejects DM tap from non-owner even when username matches an owner-like handle', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 99999, username: 'owner' },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:negative_source:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    const count = db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number };
    expect(count.c).toBe(0);
    expect(editApi).not.toHaveBeenCalled();
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
  });

  it('5a: rejects DM tap from unknown user', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 88888 },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:negative_source:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
  });

  it('5a: group tap by agent_group member accepted', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 22222, username: 'member' },
        message: { message_id: 999, chat: { id: -100200, type: 'supergroup' } },
        data: 'fb:positive:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    const row = db.prepare(`SELECT * FROM feedback`).get() as Record<string, unknown>;
    expect(row.user_id).toBe('telegram:22222');
    expect(row.kind).toBe('positive');
  });

  it('5a: group tap by non-member rejected', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 33333, username: 'outsider' },
        message: { message_id: 999, chat: { id: -100200, type: 'supergroup' } },
        data: 'fb:positive:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
    void OUTSIDER_USER_ID;
  });

  it('rejects when messaging_group is unknown to central DB (fail-closed)', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: { message_id: 999, chat: { id: 5555, type: 'private' } },
        data: 'fb:positive:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
  });

  it('5c: rejects callback with unknown briefing_id', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:positive:42:99',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(editApi).not.toHaveBeenCalled();
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 数据校验失败' }));
  });

  it('5c: rejects item_id that exists but is not in this briefing', async () => {
    seedFeedBriefing(db, 8, 84);
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:positive:84:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 数据校验失败' }));
  });

  it('5d: INSERT failure surfaces ⚠ 记录失败 instead of false ✓ 已记录', async () => {
    db.exec(`DROP TABLE feedback`);
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:positive:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect(editApi).not.toHaveBeenCalled();
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 记录失败' }));
  });

  it('5e: double-tap dedup atomic — second call produces no extra row, UI still acked', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const cb = {
      id: 'cb1',
      from: { id: 11111, username: 'owner' },
      message: { message_id: 999, chat: { id: 7777, type: 'private' } },
      data: 'fb:negative_source:42:7',
    };
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: cb,
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: cb,
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:01Z',
      authDeps: fixtureAuthDeps(),
    });
    const count = db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number };
    expect(count.c).toBe(1);
    expect(editApi).toHaveBeenCalledTimes(2);
    expect(editApi).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reply_markup: expect.objectContaining({
          inline_keyboard: [[expect.objectContaining({ text: '✓ 已记录' })]],
        }),
      }),
    );
  });

  it('inserts a fresh row after the previous one is tombstoned', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const cb = {
      id: 'cb1',
      from: { id: 11111, username: 'owner' },
      message: { message_id: 999, chat: { id: 7777, type: 'private' } },
      data: 'fb:negative_source:42:7',
    };
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: cb,
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    db.prepare(`UPDATE feedback SET undone_at = '2026-05-14T10:00:30Z', undone_reason = 'user-undo'`).run();
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: cb,
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:40Z',
      authDeps: fixtureAuthDeps(),
    });
    const count = db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number };
    expect(count.c).toBe(2);
  });

  it('falls back to numeric id when username is missing — DM owner path', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111 },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:positive:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    const row = db.prepare(`SELECT user_id FROM feedback`).get() as { user_id: string };
    expect(row.user_id).toBe('telegram:11111');
  });

  it('drops malformed callback_data without touching DB or UI', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111 },
        message: { message_id: 1, chat: { id: 7777, type: 'private' } },
        data: 'unrelated:nonsense',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(editApi).not.toHaveBeenCalled();
    expect(answerApi).not.toHaveBeenCalled();
  });

  it('pages email reader callbacks by editing the same Telegram message', async () => {
    db.prepare(
      `INSERT INTO email_digest_readers (id, logical_channel_id, content_md, cards_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      'emr-test',
      'email-digest',
      'Digest',
      JSON.stringify([
        { title: '总览', body: 'Overview' },
        { title: 'VecBench', body: 'High signal' },
      ]),
      '2026-06-02T10:00:00.000Z',
    );
    const editApi = vi.fn().mockResolvedValue(undefined);
    const editTextApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);

    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb-email',
        from: { id: 11111 },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'emr:emr-test:1',
      },
      editMessageReplyMarkup: editApi,
      editMessageText: editTextApi,
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps(),
    });

    expect(editTextApi).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('当前 2 / 2'),
        reply_markup: expect.objectContaining({
          inline_keyboard: expect.arrayContaining([
            expect.arrayContaining([expect.objectContaining({ callback_data: 'emr:emr-test:0' })]),
          ]),
        }),
      }),
    );
    expect(answerApi).toHaveBeenCalledWith({ callback_query_id: 'cb-email' });
    expect(editApi).not.toHaveBeenCalled();
  });

  it('close collapses the email reader to a reversible 重新打开 button', async () => {
    db.prepare(
      `INSERT INTO email_digest_readers (id, logical_channel_id, content_md, cards_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      'emr-close',
      'email-digest',
      'Digest',
      JSON.stringify([
        { title: '总览', body: 'Overview' },
        { title: 'VecBench', body: 'High signal' },
      ]),
      '2026-06-02T10:00:00.000Z',
    );
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);

    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb-close',
        from: { id: 11111 },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'emr:emr-close:close',
      },
      editMessageReplyMarkup: editApi,
      editMessageText: vi.fn().mockResolvedValue(undefined),
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps(),
    });

    expect(editApi).toHaveBeenCalledWith(
      expect.objectContaining({
        reply_markup: {
          inline_keyboard: [[{ text: '重新打开', callback_data: 'emr:emr-close:0' }]],
        },
      }),
    );
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '已收起' }));
  });

  it('owner pages email reader in a group with NO wired agent_group', async () => {
    const UNWIRED_GROUP_MG_ID = 'mg-group-unwired';
    db.prepare(
      `INSERT INTO email_digest_readers (id, logical_channel_id, content_md, cards_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      'emr-grp',
      'email-digest',
      'Digest',
      JSON.stringify([
        { title: '总览', body: 'Overview' },
        { title: 'VecBench', body: 'High signal' },
      ]),
      '2026-06-02T10:00:00.000Z',
    );
    const editApi = vi.fn().mockResolvedValue(undefined);
    const editTextApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);

    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb-grp',
        from: { id: 11111 },
        message: { message_id: 999, chat: { id: -100999, type: 'supergroup' } },
        data: 'emr:emr-grp:1',
      },
      editMessageReplyMarkup: editApi,
      editMessageText: editTextApi,
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps({
        getMessagingGroupByPlatform: (channelType, platformId) =>
          channelType === 'telegram' && platformId === 'telegram:-100999'
            ? { id: UNWIRED_GROUP_MG_ID, is_group: 1 }
            : undefined,
        getAgentGroupIdsForMessagingGroup: () => [],
      }),
    });

    expect(editTextApi).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('当前 2 / 2') }));
    expect(answerApi).toHaveBeenCalledWith({ callback_query_id: 'cb-grp' });
    expect(answerApi).not.toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
  });

  it('non-owner in an unwired group is still rejected on email reader (no open-up)', async () => {
    const editTextApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb-grp2',
        from: { id: 33333 },
        message: { message_id: 999, chat: { id: -100999, type: 'supergroup' } },
        data: 'emr:emr-grp:1',
      },
      editMessageReplyMarkup: vi.fn().mockResolvedValue(undefined),
      editMessageText: editTextApi,
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps({
        getMessagingGroupByPlatform: (channelType, platformId) =>
          channelType === 'telegram' && platformId === 'telegram:-100999'
            ? { id: 'mg-group-unwired', is_group: 1 }
            : undefined,
        getAgentGroupIdsForMessagingGroup: () => [],
      }),
    });
    expect(editTextApi).not.toHaveBeenCalled();
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
  });

  it('drops on fb: prefix but wrong field count', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111 },
        message: { message_id: 1, chat: { id: 7777, type: 'private' } },
        data: 'fb:negative_source:bad',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(editApi).not.toHaveBeenCalled();
    expect(answerApi).not.toHaveBeenCalled();
  });

  it('drops on unknown signal kind', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111 },
        message: { message_id: 1, chat: { id: 7777, type: 'private' } },
        data: 'fb:wat:1:2',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(editApi).not.toHaveBeenCalled();
  });

  it('insert succeeds even if editMessageReplyMarkup throws on the ack edit', async () => {
    const editApi = vi.fn().mockRejectedValue(new Error('429 Too Many Requests'));
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: { message_id: 999, chat: { id: 7777, type: 'private' } },
        data: 'fb:negative_source:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(1);
  });

  it('DM auth uses chat.type=private even when chat.id sign would mislead', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 22222 },
        message: { message_id: 999, chat: { id: -100200, type: 'private' } },
        data: 'fb:positive:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(0);
    expect(answerApi).toHaveBeenCalledWith(expect.objectContaining({ text: '⚠ 无权限' }));
  });

  it('G1: a different-signal tap on the same item supersedes the stored signal and acks ✓ 已更新', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const tap = (data: string, now: string) =>
      handleTelegramCallback({
        callbacks: feedCallbacks(db),
        callback: {
          id: 'cb',
          from: { id: 11111, username: 'owner' },
          message: { message_id: 999, chat: { id: 7777, type: 'private' } },
          data,
        },
        editMessageReplyMarkup: editApi,
        answerCallbackQuery: answerApi,
        now: () => now,
        authDeps: fixtureAuthDeps(),
      });

    await tap('fb:positive:42:7', '2026-05-14T10:00:00Z');
    await tap('fb:negative_source:42:7', '2026-05-14T10:05:00Z');

    const rows = db.prepare(`SELECT kind, raw_text, ts FROM feedback WHERE undone_at IS NULL`).all() as Array<{
      kind: string;
      raw_text: string;
      ts: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'negative', raw_text: '👎 不要再看 source', ts: '2026-05-14T10:05:00Z' });
    expect(answerApi).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining('✓ 已更新') }));
  });

  it('G1: an identical-signal re-tap stays an idempotent duplicate (no supersede, no extra row)', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const tap = () =>
      handleTelegramCallback({
        callbacks: feedCallbacks(db),
        callback: {
          id: 'cb',
          from: { id: 11111, username: 'owner' },
          message: { message_id: 999, chat: { id: 7777, type: 'private' } },
          data: 'fb:positive:42:7',
        },
        editMessageReplyMarkup: editApi,
        answerCallbackQuery: answerApi,
        now: () => '2026-05-14T10:00:00Z',
        authDeps: fixtureAuthDeps(),
      });

    await tap();
    await tap();

    expect((db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number }).c).toBe(1);
    expect(answerApi).not.toHaveBeenCalledWith(expect.objectContaining({ text: '✓ 已更新' }));
  });

  it('G4: ack relabels only the tapped item row, leaving sibling buttons intact', async () => {
    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const row = (id: number) => [
      { text: `👎 「item${id}」`, callback_data: `fb:negative_source:${id}:7` },
      { text: '🔇 不要再看这类', callback_data: `fb:negative_kind:${id}:7` },
      { text: '🌟 想多看类似', callback_data: `fb:positive:${id}:7` },
    ];
    const originalKeyboard = [row(41), row(42), row(43)];

    await handleTelegramCallback({
      callbacks: feedCallbacks(db),
      callback: {
        id: 'cb1',
        from: { id: 11111, username: 'owner' },
        message: {
          message_id: 999,
          chat: { id: 7777, type: 'private' },
          reply_markup: { inline_keyboard: originalKeyboard },
        },
        data: 'fb:negative_source:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-14T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });

    expect(editApi).toHaveBeenCalledTimes(1);
    const editedKeyboard = (editApi.mock.calls[0]![0] as { reply_markup: { inline_keyboard: unknown[][] } })
      .reply_markup.inline_keyboard;
    expect(editedKeyboard[0]).toEqual(originalKeyboard[0]);
    expect(editedKeyboard[2]).toEqual(originalKeyboard[2]);
    expect(editedKeyboard[1]).toEqual([{ text: '✓ 已记录', callback_data: 'fb:_acked' }]);
  });
});

describe('callback prefix table', () => {
  it('hands claimed data to its owner with the shared tapper context and drops the rest', async () => {
    const handle = vi.fn(
      async (ctx: Parameters<Parameters<typeof installTelegramCallbacks>[0][number]['handle']>[0]) => {
        expect(ctx.senderUserId).toBe(OWNER_USER_ID);
        expect(ctx.isInstallOwner()).toBe(true);
        expect(ctx.now()).toBe('2026-05-14T10:00:00Z');
        await ctx.toast('ok');
      },
    );
    installTelegramCallbacks([{ prefix: 'zz:', handle }]);
    expect(isClaimedTelegramCallback('zz:1')).toBe(true);
    expect(isClaimedTelegramCallback('fb:positive:1:1')).toBe(false);

    const answerCallbackQuery = vi.fn(async () => {});
    const tap = (data: string) =>
      handleTelegramCallback({
        callback: {
          id: 'q',
          from: { id: 11111 },
          data,
          message: { message_id: 1, chat: { id: 7777, type: 'private' } },
        },
        authDeps: fixtureAuthDeps(),
        editMessageReplyMarkup: vi.fn(async () => {}),
        answerCallbackQuery,
        now: () => '2026-05-14T10:00:00Z',
      });

    await tap('fb:positive:1:1');
    expect(handle).not.toHaveBeenCalled();
    expect(answerCallbackQuery).not.toHaveBeenCalled();

    await tap('zz:1');
    expect(handle).toHaveBeenCalledOnce();
    expect(answerCallbackQuery).toHaveBeenCalledWith({ callback_query_id: 'q', text: 'ok', show_alert: false });
  });
});

describe('callback toast failures', () => {
  it('does not fail the handler when Telegram refuses the toast for a stale callback', async () => {
    const handled = vi.fn();
    const answerCallbackQuery = vi.fn(async () => {
      throw new Error('Telegram answerCallbackQuery failed: 400');
    });

    await expect(
      handleTelegramCallback({
        callback: {
          id: 'stale-query',
          from: { id: 11111 },
          data: 'zz:token',
          message: { message_id: 1, chat: { id: -100200, type: 'supergroup' } },
        },
        authDeps: fixtureAuthDeps(),
        editMessageReplyMarkup: vi.fn(async () => {}),
        editMessageText: vi.fn(async (_args: EditMessageTextArgs) => {}),
        answerCallbackQuery,
        callbacks: [
          {
            prefix: 'zz:',
            async handle(context) {
              await context.answerCallbackQuery({ callback_query_id: context.callback.id, text: 'expired' });
              handled();
            },
          },
        ],
      }),
    ).resolves.toBeUndefined();

    expect(answerCallbackQuery).toHaveBeenCalledOnce();
    expect(handled).toHaveBeenCalledOnce();
  });
});
