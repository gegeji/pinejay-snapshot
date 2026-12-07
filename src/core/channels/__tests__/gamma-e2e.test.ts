import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { applyMigrations } from '../../../extensions/feeds/migrations/index.js';
import { type AuthDeps, handleTelegramCallback, installTelegramCallbacks } from '../telegram-callback.js';
import { createGammaFeedbackCallback } from '../../../extensions/feedback/telegram-callback.js';

beforeEach(() => {
  installTelegramCallbacks([createGammaFeedbackCallback({ feedDb: () => new Database(':memory:') })]);
});

function fixtureAuthDeps(): AuthDeps {
  return {
    getMessagingGroupByPlatform: () => ({ id: 'mg-test', is_group: 0 }),
    getAgentGroupIdsForMessagingGroup: () => ['agroup-test'],
    getOwnerUserIds: () => ['telegram:12345'],
    canAccessAgentGroup: () => true,
  };
}

function seedBriefing(db: Database.Database, briefingId: number, itemId: number): void {
  db.prepare(
    `INSERT INTO feed_briefings (id, briefing_date, sent_at, content_md, item_count, exploration_count, silent)
     VALUES (?, ?, ?, ?, 1, 0, 0)`,
  ).run(briefingId, `2026-05-15-${briefingId}`, '2026-05-15T09:00:00Z', '# digest');
  const src = db
    .prepare(`INSERT INTO feed_sources (kind, identifier, added_at) VALUES ('rss','test', '2026-05-15T00:00:00Z')`)
    .run();
  db.prepare(
    `INSERT INTO feed_items (id, source_id, external_id, body, fetched_at, status)
     VALUES (?, ?, ?, ?, ?, 'briefed')`,
  ).run(itemId, Number(src.lastInsertRowid), `ext-${itemId}`, 'body', '2026-05-15T08:00:00Z');
  db.prepare(
    `INSERT INTO feed_scores (item_id, score, in_pool, model_used, tier, scored_at, briefing_id)
     VALUES (?, 0.9, 1, 'test-model', 1, '2026-05-15T08:30:00Z', ?)`,
  ).run(itemId, briefingId);
}

describe('γ end-to-end', () => {
  it('Telegram callback_query → feedback row inserted + editMessageReplyMarkup called → < 200ms (no LLM)', async () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    seedBriefing(db, 7, 42);

    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const start = Date.now();
    await handleTelegramCallback({
      callbacks: [createGammaFeedbackCallback({ feedDb: () => db })],
      callback: {
        id: 'cb-test',
        from: { id: 12345, username: 'owner' },
        message: { message_id: 999, chat: { id: 1, type: 'private' } },
        data: 'fb:negative_source:42:7',
      },
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-15T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    const elapsed = Date.now() - start;

    const row = db.prepare(`SELECT * FROM feedback`).get() as Record<string, unknown>;
    expect(row.source).toBe('gamma');
    expect(row.kind).toBe('negative');
    expect(JSON.parse(row.item_ids as string)).toEqual([42]);
    expect(row.digest_briefing_id).toBe(7);
    expect(row.user_id).toBe('telegram:12345');
    expect(row.original_message_id).toBe('999');

    expect(editApi).toHaveBeenCalledTimes(1);
    expect(editApi).toHaveBeenCalledWith(expect.objectContaining({ message_id: 999, chat_id: 1 }));

    expect(elapsed).toBeLessThan(200);
  });

  it('repeated callback (same item, same user, same gamma) does not double-insert (dedup)', async () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    seedBriefing(db, 7, 42);

    const editApi = vi.fn().mockResolvedValue(undefined);
    const answerApi = vi.fn().mockResolvedValue(undefined);
    const cb = {
      id: 'cb-test',
      from: { id: 12345, username: 'owner' },
      message: { message_id: 999, chat: { id: 1, type: 'private' as const } },
      data: 'fb:positive:42:7',
    };
    await handleTelegramCallback({
      callbacks: [createGammaFeedbackCallback({ feedDb: () => db })],
      callback: cb,
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-15T10:00:00Z',
      authDeps: fixtureAuthDeps(),
    });
    await handleTelegramCallback({
      callbacks: [createGammaFeedbackCallback({ feedDb: () => db })],
      callback: cb,
      editMessageReplyMarkup: editApi,
      answerCallbackQuery: answerApi,
      now: () => '2026-05-15T10:00:01Z',
      authDeps: fixtureAuthDeps(),
    });
    const count = db.prepare(`SELECT count(*) AS c FROM feedback`).get() as { c: number };
    expect(count.c).toBe(1);
  });
});
