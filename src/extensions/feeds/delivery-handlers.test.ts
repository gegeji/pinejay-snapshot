import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import BetterSqlite3 from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/db/runtime-events.js', () => ({ recordRuntimeEvent: vi.fn() }));

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { insertEmailItems, selectPendingEmails } from '../email/queries.js';
import { handleEmitEmailDigest } from '../email/delivery-handler.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { handleEmitDailyBriefing, handleRecordSilentBriefing, handleWriteFeedScore } from './delivery-handlers.js';
import {
  insertBriefing,
  insertSource,
  selectBriefingByMessageRef,
  selectPending,
  updateBriefingChannelMsgRef,
  upsertItems,
} from './queries.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;
let seedCounter: number;

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-delivery-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
  seedCounter = 0;
  const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
  vi.mocked(recordRuntimeEvent).mockClear();
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function seedPendingItem(): { id: number } {
  seedCounter++;
  const sourceId = insertSource(db, { kind: 'rss', identifier: `source-${seedCounter}` });
  upsertItems(db, sourceId, [{ external_id: `a-${seedCounter}`, body: 'A', fetched_at: '2026-05-08T00:00:00.000Z' }]);
  return selectPending(db, 1)[0];
}

function seedPendingItemRaw(): { id: number } {
  seedCounter++;
  const sourceId = insertSource(db, { kind: 'rss', identifier: `raw-source-${seedCounter}` });
  upsertItems(db, sourceId, [{ external_id: `r-${seedCounter}`, body: 'A', fetched_at: '2026-05-08T00:00:00.000Z' }]);
  const row = db.prepare('SELECT id FROM feed_items WHERE source_id = ? ORDER BY id DESC LIMIT 1').get(sourceId) as {
    id: number;
  };
  return { id: row.id };
}

const TEST_FEEDBACK_BUTTON_LIMIT = 12;

function briefItems(
  ...ids: number[]
): Array<{ item_id: number; group: string; headline: string; summary: string; paragraph: string }> {
  return ids.map((id, i) => ({
    item_id: id,
    group: '模型',
    headline: `头条 ${i + 1}`,
    summary: `第 ${i + 1} 条的频道摘要段。`,
    paragraph: `第 ${i + 1} 条的深度展开段。`,
  }));
}

function emitDeps(
  onSend: (
    text: string,
    items: unknown,
    briefingId: number,
    telegramRichBlocks: unknown[],
  ) => void | Promise<void> = () => undefined,
) {
  return {
    feedbackButtonLimit: TEST_FEEDBACK_BUTTON_LIMIT,
    publishTelegraph: async (): Promise<string | null> => null,
    sendMessage: async (
      text: string,
      items: unknown,
      briefingId: number,
      telegramRichBlocks: unknown[],
    ): Promise<void> => {
      await onSend(text, items, briefingId, telegramRichBlocks);
    },
  };
}

describe('handleWriteFeedScore', () => {
  it('inserts a score row and flips item status to scored', async () => {
    const item = seedPendingItem();

    await handleWriteFeedScore(db, {
      item_id: item.id,
      score: 7.5,
      in_pool: true,
      recommendation: 'read',
      reason: 'useful',
      model_used: 'codex/gpt-5.5',
      tier: 1,
    });

    const itemRow = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(item.id) as { status: string };
    const scoreRow = db.prepare('SELECT score, in_pool FROM feed_scores WHERE item_id = ?').get(item.id) as {
      score: number;
      in_pool: number;
    };
    expect(itemRow.status).toBe('scored');
    expect(scoreRow).toEqual({ score: 7.5, in_pool: 1 });
  });

  it('rejects invalid payloads before mutating feed.db', async () => {
    const item = seedPendingItem();

    await expect(
      handleWriteFeedScore(db, {
        item_id: item.id,
        score: 99,
        in_pool: true,
        model_used: 'codex/gpt-5.5',
        tier: 1,
      }),
    ).rejects.toThrow('invalid feed score payload');

    const count = db.prepare('SELECT count(*) AS count FROM feed_scores').get() as { count: number };
    expect(count.count).toBe(0);
  });

  it('rejects nonexistent item ids before mutating feed.db', async () => {
    await expect(
      handleWriteFeedScore(db, {
        item_id: 404,
        score: 5,
        in_pool: false,
        model_used: 'codex/gpt-5.5',
        tier: 1,
      }),
    ).rejects.toThrow('invalid feed score payload');

    const count = db.prepare('SELECT count(*) AS count FROM feed_scores').get() as { count: number };
    expect(count.count).toBe(0);
  });

  it('throws PermanentDeliveryError (not a retryable Error) for an already-pruned item id', async () => {
    const err = await handleWriteFeedScore(db, {
      item_id: 999_999,
      score: 5,
      in_pool: false,
      model_used: 'codex/gpt-5.5',
      tier: 1,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentDeliveryError);
    expect((err as PermanentDeliveryError).reason).toBe('invalid-feed-score-payload');
    expect((err as PermanentDeliveryError).throwSite).toBe(
      'src/extensions/feeds/delivery-handlers.ts:handleWriteFeedScore:invalid-payload',
    );
    expect((err as PermanentDeliveryError).errorClass).toBe('ValidationError');

    const count = db.prepare('SELECT count(*) AS count FROM feed_scores').get() as { count: number };
    expect(count.count).toBe(0);
  });

  it('treats replayed score operations as no-ops but accepts matching payloads from different operations', async () => {
    const item = seedPendingItem();
    const input = {
      item_id: item.id,
      score: 7,
      in_pool: true,
      model_used: 'codex/gpt-5.5',
      tier: 1 as const,
    };

    await handleWriteFeedScore(db, input, 'message-1');
    await handleWriteFeedScore(db, input, 'message-1');
    await handleWriteFeedScore(db, input, 'message-2');

    const rows = db
      .prepare('SELECT operation_id FROM feed_scores WHERE item_id = ? ORDER BY id')
      .all(item.id) as Array<{ operation_id: string | null }>;
    expect(rows).toEqual([{ operation_id: 'message-1' }, { operation_id: 'message-2' }]);
  });

  it('retries through a transient SQLITE_BUSY write and succeeds without emitting a failure event', async () => {
    const item = seedPendingItem();
    const blocker = new BetterSqlite3(path.join(tmpDir, 'feed.db'));
    blocker.pragma('journal_mode = WAL');
    blocker.exec('BEGIN IMMEDIATE');
    try {
      setTimeout(() => blocker.exec('COMMIT'), 20);

      await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });

      const scoreRow = db.prepare('SELECT score FROM feed_scores WHERE item_id = ?').get(item.id) as
        { score: number } | undefined;
      expect(scoreRow?.score).toBe(9);
      const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
      expect(recordRuntimeEvent).not.toHaveBeenCalled();
    } finally {
      blocker.close();
    }
  });

  it('emits feed.score-write-failed with evidence and rethrows the raw SqliteError after exhausting local retries', async () => {
    const item = seedPendingItem();
    const blocker = new BetterSqlite3(path.join(tmpDir, 'feed.db'));
    blocker.pragma('journal_mode = WAL');
    blocker.exec('BEGIN IMMEDIATE');
    try {
      const err = await handleWriteFeedScore(db, {
        item_id: item.id,
        score: 9,
        in_pool: true,
        model_used: 'm',
        tier: 1,
      }).catch((e: unknown) => e);

      expect(err).not.toBeInstanceOf(PermanentDeliveryError);
      expect(err).toBeInstanceOf(Error);
      const sqliteErr = err as Error & { code?: string };
      expect(sqliteErr.name).toBe('SqliteError');
      expect(sqliteErr.code).toBe('SQLITE_BUSY');

      const { recordRuntimeEvent } = await import('../../shared/db/runtime-events.js');
      expect(recordRuntimeEvent).toHaveBeenCalledTimes(1);
      const call = vi.mocked(recordRuntimeEvent).mock.calls[0]![0];
      expect(call.severity).toBe('error');
      expect(call.detail).toMatchObject({
        kind: 'feed.score-write-failed',
        itemId: item.id,
        attempts: 4,
        errorCode: 'SQLITE_BUSY',
      });
      expect((call.detail as { error: string }).error).toBeTruthy();

      const count = db.prepare('SELECT count(*) AS count FROM feed_scores').get() as { count: number };
      expect(count.count).toBe(0);
    } finally {
      blocker.exec('COMMIT');
      blocker.close();
    }
  });
});

describe('handleEmitDailyBriefing', () => {
  it('writes a briefing, marks items briefed, and sends the digest text', async () => {
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    const sent: string[] = [];
    let sentBlocks: unknown[] = [];

    await handleEmitDailyBriefing(
      db,
      {
        briefing_date: '2026-05-08',
        items: briefItems(item.id),
        exploration_count: 0,
      },
      emitDeps((text, _items, _briefingId, blocks) => {
        sent.push(text);
        sentBlocks = blocks;
      }),
    );

    const briefing = db.prepare('SELECT content_md, item_count, silent FROM feed_briefings').get() as {
      content_md: string;
      item_count: number;
      silent: number;
    };
    const itemRow = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(item.id) as { status: string };
    const scoreRow = db.prepare('SELECT briefing_id FROM feed_scores WHERE item_id = ?').get(item.id) as {
      briefing_id: number | null;
    };
    expect(briefing.item_count).toBe(1);
    expect(briefing.silent).toBe(0);
    expect(briefing.content_md).toContain('头条 1');
    expect(briefing.content_md).toContain('第 1 条的频道摘要段。');
    expect(itemRow.status).toBe('briefed');
    expect(scoreRow.briefing_id).toEqual(expect.any(Number));
    expect(sent).toEqual([briefing.content_md]);
    expect(sentBlocks).toEqual([
      { type: 'heading', size: 3, text: '🗞 今日情报 · 5/8 · 共 1 条' },
      { type: 'paragraph', text: '目录可查看摘要与原文（见下方按钮）' },
      { type: 'heading', size: 5, text: '模型' },
      {
        type: 'list',
        items: [
          {
            type: '1',
            value: 1,
            blocks: [
              { type: 'paragraph', text: '头条 1' },
              { type: 'paragraph', text: '第 1 条的频道摘要段。' },
            ],
          },
        ],
      },
    ]);
  });

  it('does not mutate feed.db when sendMessage fails', async () => {
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });

    await expect(
      handleEmitDailyBriefing(
        db,
        {
          briefing_date: '2026-05-08',
          items: briefItems(item.id),
          exploration_count: 0,
        },
        emitDeps(() => {
          throw new Error('send failed');
        }),
        'briefing-send-fails',
      ),
    ).rejects.toThrow('send failed');

    const briefingCount = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    const itemRow = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(item.id) as { status: string };
    const scoreRow = db.prepare('SELECT briefing_id FROM feed_scores WHERE item_id = ?').get(item.id) as {
      briefing_id: number | null;
    };
    expect(briefingCount.count).toBe(0);
    expect(itemRow.status).toBe('scored');
    expect(scoreRow.briefing_id).toBeNull();
  });

  it('replaces an empty silent placeholder when a later daily digest has items', async () => {
    await handleRecordSilentBriefing(db, { briefing_date: '2026-05-08', reason: 'no_new_value' }, 'empty-pool');
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    const sent: string[] = [];

    await handleEmitDailyBriefing(
      db,
      {
        briefing_date: '2026-05-08',
        items: briefItems(item.id),
        exploration_count: 0,
      },
      emitDeps((text) => void sent.push(text)),
      'non-silent-after-empty',
    );

    const rows = db.prepare('SELECT content_md, item_count, silent, operation_id FROM feed_briefings').all() as Array<{
      content_md: string;
      item_count: number;
      silent: number;
      operation_id: string | null;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ item_count: 1, silent: 0, operation_id: 'non-silent-after-empty' });
    expect(rows[0]!.content_md).toContain('头条 1');
    expect(sent).toEqual([rows[0]!.content_md]);
  });

  it('replaces a legacy empty NON-silent placeholder when a later daily digest has items', async () => {
    db.prepare(
      `INSERT INTO feed_briefings (briefing_date, sent_at, content_md, item_count, exploration_count, silent)
       VALUES ('2026-05-12', '2026-05-12T00:00:00.000Z', '<silent>', 0, 0, 0)`,
    ).run();
    const item = seedPendingItemRaw();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    const sent: string[] = [];

    await handleEmitDailyBriefing(
      db,
      {
        briefing_date: '2026-05-12',
        items: briefItems(item.id),
        exploration_count: 0,
      },
      emitDeps((text) => void sent.push(text)),
      'real-after-legacy-empty',
    );

    const rows = db
      .prepare('SELECT content_md, item_count, silent FROM feed_briefings WHERE briefing_date = ?')
      .all('2026-05-12') as Array<{ content_md: string; item_count: number; silent: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ item_count: 1, silent: 0 });
    expect(rows[0]!.content_md).toContain('头条 1');
    expect(sent).toEqual([rows[0]!.content_md]);
  });

  it('rejects same-date briefing conflicts before sending a digest', async () => {
    const firstItem = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: firstItem.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    await handleEmitDailyBriefing(
      db,
      {
        briefing_date: '2026-05-08',
        items: briefItems(firstItem.id),
        exploration_count: 0,
      },
      emitDeps(),
      'first-digest',
    );
    const secondItem = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: secondItem.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    const sent: string[] = [];

    const dupeError = await handleEmitDailyBriefing(
      db,
      {
        briefing_date: '2026-05-08',
        items: briefItems(secondItem.id),
        exploration_count: 0,
      },
      emitDeps((text) => void sent.push(text)),
      'second-digest',
    ).catch((err) => err);
    expect(dupeError).toBeInstanceOf(PermanentDeliveryError);
    expect((dupeError as PermanentDeliveryError).message).toBe('daily briefing already exists for date');
    expect((dupeError as PermanentDeliveryError).reason).toBe('duplicate-briefing');
    expect((dupeError as PermanentDeliveryError).throwSite).toBe(
      'src/extensions/feeds/delivery-handlers.ts:handleEmitDailyBriefing:duplicate-briefing',
    );
    expect((dupeError as PermanentDeliveryError).errorClass).toBe('DuplicateError');

    const briefingCount = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    expect(briefingCount.count).toBe(1);
    expect(sent).toEqual([]);
  });

  it('rejects duplicate briefing item ids before mutating feed.db', async () => {
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });

    await expect(
      handleEmitDailyBriefing(
        db,
        {
          briefing_date: '2026-05-08',
          items: briefItems(item.id, item.id),
          exploration_count: 0,
        },
        emitDeps(),
      ),
    ).rejects.toThrow('invalid daily briefing payload');

    const briefingCount = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    const itemRow = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(item.id) as { status: string };
    expect(briefingCount.count).toBe(0);
    expect(itemRow.status).toBe('scored');
  });

  it('treats replayed briefing operations as no-ops after successful mutation', async () => {
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    const sent: string[] = [];
    const input = {
      briefing_date: '2026-05-08',
      items: briefItems(item.id),
      exploration_count: 0,
    };

    await handleEmitDailyBriefing(
      db,
      input,
      emitDeps((text) => void sent.push(text)),
      'briefing-1',
    );
    await handleEmitDailyBriefing(
      db,
      input,
      emitDeps((text) => void sent.push(text)),
      'briefing-1',
    );

    const briefingRows = db.prepare('SELECT operation_id FROM feed_briefings').all() as Array<{
      operation_id: string | null;
    }>;
    const scoreRows = db.prepare('SELECT briefing_id FROM feed_scores WHERE item_id = ?').all(item.id) as Array<{
      briefing_id: number | null;
    }>;
    expect(briefingRows).toEqual([{ operation_id: 'briefing-1' }]);
    expect(scoreRows).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('头条 1');
  });

  it('does not treat matching briefing payloads from different operations as replay', async () => {
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 9, in_pool: true, model_used: 'm', tier: 1 });
    const input = {
      briefing_date: '2026-05-08',
      items: briefItems(item.id),
      exploration_count: 0,
    };

    await handleEmitDailyBriefing(db, input, emitDeps(), 'briefing-1');
    await expect(handleEmitDailyBriefing(db, input, emitDeps(), 'briefing-2')).rejects.toThrow(
      'invalid daily briefing payload',
    );

    const briefingCount = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    expect(briefingCount.count).toBe(1);
  });

  it('rejects invalid briefing payloads before mutating feed.db', async () => {
    const err = await handleEmitDailyBriefing(
      db,
      {
        briefing_date: 'bad-date',
        items: [],
        exploration_count: -1,
      },
      emitDeps(),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentDeliveryError);
    expect((err as PermanentDeliveryError).reason).toBe('invalid-briefing-payload');
    expect((err as PermanentDeliveryError).throwSite).toBe(
      'src/extensions/feeds/delivery-handlers.ts:parseEmitDailyBriefingInput',
    );
    expect((err as PermanentDeliveryError).errorClass).toBe('ValidationError');

    const count = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    expect(count.count).toBe(0);
  });

  it('rejects nonexistent briefing item ids before mutating feed.db', async () => {
    const err = await handleEmitDailyBriefing(
      db,
      {
        briefing_date: '2026-05-08',
        items: briefItems(404),
        exploration_count: 0,
      },
      emitDeps(),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentDeliveryError);
    expect((err as PermanentDeliveryError).reason).toBe('invalid-briefing-payload');
    expect((err as PermanentDeliveryError).throwSite).toBe(
      'src/extensions/feeds/delivery-handlers.ts:handleEmitDailyBriefing:invalid-payload',
    );

    const count = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    expect(count.count).toBe(0);
  });

  it('rejects existing pending item ids before mutating feed.db', async () => {
    const item = seedPendingItem();

    await expect(
      handleEmitDailyBriefing(
        db,
        {
          briefing_date: '2026-05-08',
          items: briefItems(item.id),
          exploration_count: 0,
        },
        emitDeps(),
      ),
    ).rejects.toThrow('invalid daily briefing payload');

    const briefingCount = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    const itemRow = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(item.id) as { status: string };
    expect(briefingCount.count).toBe(0);
    expect(itemRow.status).toBe('pending');
  });

  it('rejects scored items whose latest Tier 1 score is not in pool before mutating feed.db', async () => {
    const item = seedPendingItem();
    await handleWriteFeedScore(db, { item_id: item.id, score: 3, in_pool: false, model_used: 'm', tier: 1 });

    await expect(
      handleEmitDailyBriefing(
        db,
        {
          briefing_date: '2026-05-08',
          items: briefItems(item.id),
          exploration_count: 0,
        },
        emitDeps(),
      ),
    ).rejects.toThrow('invalid daily briefing payload');

    const briefingCount = db.prepare('SELECT count(*) AS count FROM feed_briefings').get() as { count: number };
    const itemRow = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(item.id) as { status: string };
    const scoreRow = db.prepare('SELECT briefing_id FROM feed_scores WHERE item_id = ?').get(item.id) as {
      briefing_id: number | null;
    };
    expect(briefingCount.count).toBe(0);
    expect(itemRow.status).toBe('scored');
    expect(scoreRow.briefing_id).toBeNull();
  });
});

describe('handleEmitEmailDigest', () => {
  it('sends the agent-written digest and marks only selected email rows summarized after send', async () => {
    insertEmailItems(db, [
      {
        account: 'personal@example.test',
        account_label: 'Personal',
        message_id: 'email-1',
        from_email: 'sender@example.test',
        from_name: 'Sender',
        subject: 'Research update',
        body: 'Body',
        received_at: '2026-05-08T01:00:00.000Z',
        fetched_at: '2026-05-08T01:01:00.000Z',
      },
    ]);
    const [row] = selectPendingEmails(db, { limit: 10 });
    const sent: string[] = [];

    await handleEmitEmailDigest(
      db,
      {
        logical_channel_id: 'email-digest',
        content_md: '## 邮件摘要\n- Research update: 有价值',
        item_ids: [row!.id],
      },
      {
        sendMessage: async (_logicalChannelId, text) => void sent.push(text),
        now: () => new Date('2026-05-08T02:00:00.000Z'),
      },
    );

    expect(sent).toEqual(['## 邮件摘要\n- Research update: 有价值']);
    expect(selectPendingEmails(db, { limit: 10 })).toEqual([]);
  });

  it('host-prepends the backlog banner when delivered rows predate the window', async () => {
    insertEmailItems(db, [
      {
        account: 'personal@example.test',
        account_label: 'Personal',
        message_id: 'stale-1',
        from_email: 'sender@example.test',
        subject: 'Old workshop recap',
        body: 'Body',
        received_at: '2026-05-28T01:00:00.000Z',
        fetched_at: '2026-05-28T01:01:00.000Z',
      },
    ]);
    const [row] = selectPendingEmails(db, { limit: 10 });
    const sent: string[] = [];

    await handleEmitEmailDigest(
      db,
      {
        logical_channel_id: 'email-digest',
        content_md: '### 学校 / 活动\n- Old workshop recap',
        item_ids: [row!.id],
      },
      {
        sendMessage: async (_logicalChannelId, text) => void sent.push(text),
        now: () => new Date('2026-06-04T06:00:00.000Z'),
      },
    );

    expect(sent[0]).toBe('⚠️ 积压补发 · 最早收于 7 天前 · 部分内容可能已过期\n\n### 学校 / 活动\n- Old workshop recap');
  });

  it('dedupes an agent-written backlog banner instead of stacking a second one', async () => {
    insertEmailItems(db, [
      {
        account: 'personal@example.test',
        account_label: 'Personal',
        message_id: 'stale-2',
        from_email: 'sender@example.test',
        subject: 'Old notice',
        body: 'Body',
        received_at: '2026-05-28T01:00:00.000Z',
        fetched_at: '2026-05-28T01:01:00.000Z',
      },
    ]);
    const [row] = selectPendingEmails(db, { limit: 10 });
    const sent: string[] = [];

    await handleEmitEmailDigest(
      db,
      {
        logical_channel_id: 'email-digest',
        content_md: '⚠️ 积压补发 · 最早收于 6 天前 · 部分内容可能已过期\n\n### 学校 / 活动\n- Old notice',
        item_ids: [row!.id],
      },
      {
        sendMessage: async (_logicalChannelId, text) => void sent.push(text),
        now: () => new Date('2026-06-04T06:00:00.000Z'),
      },
    );

    expect(sent[0]).toBe('⚠️ 积压补发 · 最早收于 7 天前 · 部分内容可能已过期\n\n### 学校 / 活动\n- Old notice');
    expect(sent[0]!.match(/积压补发/g)).toHaveLength(1);
  });

  it('does not mark email rows summarized when digest delivery fails', async () => {
    insertEmailItems(db, [
      {
        account: 'personal@example.test',
        account_label: 'Personal',
        message_id: 'email-1',
        from_email: 'sender@example.test',
        subject: 'Research update',
        body: 'Body',
        received_at: '2026-05-08T01:00:00.000Z',
        fetched_at: '2026-05-08T01:01:00.000Z',
      },
    ]);
    const [row] = selectPendingEmails(db, { limit: 10 });

    await expect(
      handleEmitEmailDigest(
        db,
        {
          logical_channel_id: 'email-digest',
          content_md: '## 邮件摘要',
          item_ids: [row!.id],
        },
        {
          sendMessage: async () => {
            throw new Error('send failed');
          },
        },
      ),
    ).rejects.toThrow('send failed');

    expect(selectPendingEmails(db, { limit: 10 }).map((item) => item.id)).toEqual([row!.id]);
  });
});

describe('handleEmitDailyBriefing — empty item_ids defense', () => {
  it('writes silent row reason=agent_emitted_empty and does NOT call sendMessage', async () => {
    const sendMessage = vi.fn();
    await handleEmitDailyBriefing(
      db,
      { briefing_date: '2026-05-12', items: [], exploration_count: 0 },
      emitDeps(sendMessage),
      'op-empty',
    );
    expect(sendMessage).not.toHaveBeenCalled();
    const row = db.prepare(`SELECT silent, reason FROM feed_briefings WHERE briefing_date = ?`).get('2026-05-12') as {
      silent: number;
      reason: string;
    };
    expect(row.silent).toBe(1);
    expect(row.reason).toBe('agent_emitted_empty');
  });
});

describe('channel_msg_ref writeback (G7)', () => {
  it('a delivered digest ref resolves back to its briefing via selectBriefingByMessageRef', () => {
    const id = insertBriefing(db, {
      briefing_date: '2026-06-27',
      sent_at: '2026-06-27T22:00:00.000Z',
      content_md: 'body',
      item_count: 1,
      exploration_count: 0,
      silent: false,
      operation_id: 'op-g7',
      reason: null,
    });
    expect(selectBriefingByMessageRef(db, '7777:42')).toBeNull();
    updateBriefingChannelMsgRef(db, id, '7777:42');
    expect(selectBriefingByMessageRef(db, '7777:42')?.id).toBe(id);
    db.prepare("UPDATE feed_briefings SET reading_id='reader-test' WHERE id=?").run(id);
    db.prepare('INSERT INTO feed_reading_messages VALUES (?,?,?,?,?)').run(
      'reader-test',
      'telegram:7777',
      '43',
      '337',
      '{}',
    );
    expect(selectBriefingByMessageRef(db, '7777:43')?.id).toBe(id);
    expect(selectBriefingByMessageRef(db, '7777:42')?.id).toBe(id);
  });
});

describe('handleRecordSilentBriefing', () => {
  it('inserts a silent feed_briefings row with reason', async () => {
    await handleRecordSilentBriefing(db, {
      briefing_date: '2026-05-12',
      reason: 'no_new_value',
    });
    const row = db
      .prepare(`SELECT silent, reason, item_count FROM feed_briefings WHERE briefing_date = ?`)
      .get('2026-05-12') as { silent: number; reason: string; item_count: number };
    expect(row.silent).toBe(1);
    expect(row.reason).toBe('no_new_value');
    expect(row.item_count).toBe(0);
  });

  it('rejects invalid reason', async () => {
    await expect(handleRecordSilentBriefing(db, { briefing_date: '2026-05-12', reason: 'bogus' })).rejects.toThrow(
      /reason/,
    );
  });

  it('is idempotent on repeated identical record (delivery replay)', async () => {
    await handleRecordSilentBriefing(db, { briefing_date: '2026-05-12', reason: 'no_new_value' }, 'op-1');
    await handleRecordSilentBriefing(db, { briefing_date: '2026-05-12', reason: 'no_new_value' }, 'op-1');
    const rows = db.prepare(`SELECT * FROM feed_briefings WHERE briefing_date = ?`).all('2026-05-12');
    expect(rows).toHaveLength(1);
  });
});
