import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { TERMINAL_CONFIRM_THRESHOLD } from './backoff.js';
import { openFeedDb, closeFeedDb } from './db.js';
import { applyMigrations } from './migrations/index.js';
import {
  computeFeedFetcherHealth,
  FEED_ITEM_BODY_MAX_CHARS,
  insertBriefing,
  insertScore,
  insertSource,
  markItemsBriefed,
  selectEmitableBriefingItems,
  selectInPoolToday,
  selectPending,
  selectRecentBriefings,
  upsertItems,
} from './queries.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-queries-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createSource(identifier = 'https://example.test/feed.xml'): number {
  return insertSource(db, {
    kind: 'rss',
    identifier,
    display_name: 'Example',
    category: 'research',
    weight: 1.5,
    enabled: true,
  });
}

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

describe('feed query helpers', () => {
  it('upserts sources by kind and identifier while updating mutable metadata', () => {
    const firstId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://example.test/feed.xml',
      display_name: 'Example',
      category: 'research',
      weight: 1,
      enabled: true,
    });

    const secondId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://example.test/feed.xml',
      display_name: 'Example Updated',
      category: 'daily',
      weight: 2,
      enabled: false,
    });

    const row = db.prepare('SELECT * FROM feed_sources WHERE id = ?').get(firstId) as {
      display_name: string;
      category: string;
      weight: number;
      enabled: number;
      added_at: string;
    };

    expect(secondId).toBe(firstId);
    expect(row).toMatchObject({
      display_name: 'Example Updated',
      category: 'daily',
      weight: 2,
      enabled: 0,
    });
    expect(row.added_at).toEqual(expect.any(String));
  });

  it('inserts a source with only kind and identifier', () => {
    const sourceId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://minimal.example.test/feed.xml',
    });

    const row = db.prepare('SELECT id, added_at FROM feed_sources WHERE id = ?').get(sourceId) as {
      id: number;
      added_at: string;
    };

    expect(row.id).toBe(sourceId);
    expect(row.added_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(row.added_at))).toBe(false);
  });

  it('accepts x_home sources as first-class feed sources', () => {
    const sourceId = insertSource(db, {
      kind: 'x_home',
      identifier: 'home',
      display_name: 'X Home Timeline',
    });

    const row = db.prepare('SELECT kind, identifier, display_name FROM feed_sources WHERE id = ?').get(sourceId);

    expect(row).toEqual({
      kind: 'x_home',
      identifier: 'home',
      display_name: 'X Home Timeline',
    });
  });

  it('preserves omitted source metadata while allowing explicit nullable clears', () => {
    const sourceId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://preserve.example.test/feed.xml',
      display_name: 'Preserve Me',
      category: 'ops',
      weight: 3,
      enabled: false,
    });

    const sameId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://preserve.example.test/feed.xml',
    });

    const preserved = db
      .prepare('SELECT display_name, category, weight, enabled FROM feed_sources WHERE id = ?')
      .get(sourceId) as {
      display_name: string | null;
      category: string | null;
      weight: number;
      enabled: number;
    };

    expect(sameId).toBe(sourceId);
    expect(preserved).toEqual({
      display_name: 'Preserve Me',
      category: 'ops',
      weight: 3,
      enabled: 0,
    });

    insertSource(db, {
      kind: 'rss',
      identifier: 'https://preserve.example.test/feed.xml',
      display_name: null,
      category: null,
    });

    const cleared = db
      .prepare('SELECT display_name, category, weight, enabled FROM feed_sources WHERE id = ?')
      .get(sourceId) as {
      display_name: string | null;
      category: string | null;
      weight: number;
      enabled: number;
    };

    expect(cleared).toEqual({
      display_name: null,
      category: null,
      weight: 3,
      enabled: 0,
    });
  });

  it('writes the kind-aware default min_interval_seconds on insert', () => {
    const podcastId = insertSource(db, {
      kind: 'podcast',
      identifier: 'https://www.youtube.com/feeds/videos.xml?channel_id=PODCAST1',
      display_name: 'Test Podcast',
    });
    const xUserId = insertSource(db, {
      kind: 'x_user',
      identifier: 'alice',
      display_name: 'Alice',
    });
    const rssId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://example.test/rss.xml',
      display_name: 'Example',
    });

    const read = (id: number) =>
      db.prepare('SELECT min_interval_seconds FROM feed_sources WHERE id = ?').get(id) as {
        min_interval_seconds: number;
      };

    expect(read(podcastId).min_interval_seconds).toBe(3600);
    expect(read(xUserId).min_interval_seconds).toBe(1800);
    expect(read(rssId).min_interval_seconds).toBe(1800);
  });

  it('upsert leaves operator-curated min_interval_seconds unchanged on conflict', () => {
    const firstId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://r.jintiankansha.me/sample',
      display_name: 'Bridged Feed',
    });

    db.prepare('UPDATE feed_sources SET min_interval_seconds = 1200 WHERE id = ?').run(firstId);

    const secondId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://r.jintiankansha.me/sample',
      display_name: 'Bridged Feed Renamed',
    });
    expect(secondId).toBe(firstId);

    const row = db.prepare('SELECT min_interval_seconds FROM feed_sources WHERE id = ?').get(firstId) as {
      min_interval_seconds: number;
    };
    expect(row.min_interval_seconds).toBe(1200);
  });

  it('ignores duplicate feed items by source and external id so the first write wins', () => {
    const sourceId = createSource();

    expect(
      upsertItems(db, sourceId, [
        {
          external_id: 'item-1',
          url: 'https://example.test/1',
          author: 'Ada',
          title: 'First title',
          body: 'First body',
          posted_at: '2026-05-08T01:00:00.000Z',
          fetched_at: '2026-05-08T02:00:00.000Z',
          is_retweet: false,
          is_reply: false,
          linked_urls: ['https://linked.test/a'],
        },
      ]),
    ).toBe(1);

    expect(
      upsertItems(db, sourceId, [
        {
          external_id: 'item-1',
          url: 'https://example.test/1-updated',
          author: 'Grace',
          title: 'Second title',
          body: 'Second body',
          posted_at: '2026-05-08T03:00:00.000Z',
          fetched_at: '2026-05-08T04:00:00.000Z',
          is_retweet: true,
          is_reply: true,
          linked_urls: ['https://linked.test/b'],
        },
      ]),
    ).toBe(0);

    const row = db
      .prepare('SELECT * FROM feed_items WHERE source_id = ? AND external_id = ?')
      .get(sourceId, 'item-1') as {
      url: string;
      author: string;
      title: string;
      body: string;
      fetched_at: string;
      is_retweet: number;
      is_reply: number;
      linked_urls: string;
    };

    expect(row).toMatchObject({
      url: 'https://example.test/1',
      author: 'Ada',
      title: 'First title',
      body: 'First body',
      fetched_at: '2026-05-08T02:00:00.000Z',
      is_retweet: 0,
      is_reply: 0,
      linked_urls: JSON.stringify(['https://linked.test/a']),
    });
  });

  it('caps an oversized body at write time so no single feed_items row can blow up a batch tool result (2026-07 unbounded-body fix)', () => {
    const sourceId = createSource();
    const oversized = 'x'.repeat(FEED_ITEM_BODY_MAX_CHARS + 10_000);

    upsertItems(db, sourceId, [
      {
        external_id: 'huge',
        body: oversized,
        fetched_at: '2026-05-08T02:00:00.000Z',
      },
    ]);

    const row = db
      .prepare('SELECT body FROM feed_items WHERE source_id = ? AND external_id = ?')
      .get(sourceId, 'huge') as {
      body: string;
    };
    expect(row.body.length).toBeLessThan(oversized.length);
    expect(row.body.length).toBeLessThanOrEqual(FEED_ITEM_BODY_MAX_CHARS + 100);
    expect(row.body).toContain('[truncated');
  });

  it('does not touch a body within the cap', () => {
    const sourceId = createSource();
    const body = 'a normal, short body';

    upsertItems(db, sourceId, [{ external_id: 'small', body, fetched_at: '2026-05-08T02:00:00.000Z' }]);

    const row = db
      .prepare('SELECT body FROM feed_items WHERE source_id = ? AND external_id = ?')
      .get(sourceId, 'small') as {
      body: string;
    };
    expect(row.body).toBe(body);
  });

  it('selects only pending items oldest first', () => {
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'newer',
        body: 'Newer',
        fetched_at: '2026-05-08T03:00:00.000Z',
      },
      {
        external_id: 'older',
        body: 'Older',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
      {
        external_id: 'middle',
        body: 'Middle',
        fetched_at: '2026-05-08T02:00:00.000Z',
      },
    ]);
    db.prepare("UPDATE feed_items SET status = 'scored' WHERE external_id = 'middle'").run();

    expect(selectPending(db, 10).map((item) => item.external_id)).toEqual(['older', 'newer']);
    expect(selectPending(db, 1).map((item) => item.external_id)).toEqual(['older']);
    expect(selectPending(db, 1)[0]).toMatchObject({ source_kind: 'rss', source_category: 'research' });
  });

  it('selectPending ignores pending items from disabled sources', () => {
    const enabledSourceId = insertSource(db, { kind: 'x_user', identifier: '@enabled' });
    const disabledSourceId = insertSource(db, {
      kind: 'rss',
      identifier: 'https://disabled.example/feed.xml',
      enabled: false,
    });
    upsertItems(db, enabledSourceId, [
      {
        external_id: 'enabled-item',
        body: 'enabled item',
        fetched_at: '2026-05-08T02:00:00.000Z',
      },
    ]);
    upsertItems(db, disabledSourceId, [
      {
        external_id: 'disabled-item',
        body: 'disabled item',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
    ]);

    expect(selectPending(db, 10).map((item) => item.external_id)).toEqual(['enabled-item']);
  });

  it('selectPending excludes items older than the default feed freshness window', () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    upsertItems(db, sourceId, [
      {
        external_id: 'fresh',
        body: 'fresh tweet',
        posted_at: '2026-05-08T12:00:00.000Z',
        fetched_at: '2026-05-09T12:00:00.000Z',
      },
      {
        external_id: 'stale-pinned',
        body: 'old pinned tweet',
        posted_at: '2023-01-24T20:14:18.000Z',
        fetched_at: '2026-05-09T12:00:00.000Z',
      },
    ]);

    expect(
      selectPending(db, 10, { now: new Date('2026-05-09T12:00:00.000Z') }).map((item) => item.external_id),
    ).toEqual(['fresh']);
  });

  it('selectPending keeps undated items so non-X feeds are not silently discarded', () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    upsertItems(db, sourceId, [
      {
        external_id: 'undated',
        body: 'undated item',
        posted_at: null,
        fetched_at: '2026-05-09T12:00:00.000Z',
      },
    ]);

    expect(selectPending(db, 10).map((item) => item.external_id)).toEqual(['undated']);
  });

  it('selectPending keeps dated RSS items when SQLite cannot parse their date format', () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    upsertItems(db, sourceId, [
      {
        external_id: 'rfc822',
        body: 'RSS item with RFC 822 pubDate',
        posted_at: 'Fri, 08 May 2026 00:00:00 GMT',
        fetched_at: '2026-05-09T12:00:00.000Z',
      },
    ]);

    expect(
      selectPending(db, 10, { now: new Date('2026-05-09T12:00:00.000Z') }).map((item) => item.external_id),
    ).toEqual(['rfc822']);
  });

  it('selectPending keeps a freshly-fetched RSS item even when its posted_at predates the window', () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/backdated.xml' });
    upsertItems(db, sourceId, [
      {
        external_id: 'backdated',
        body: 'republished-from-archive',
        posted_at: '2026-04-09T12:00:00.000Z',
        fetched_at: '2026-05-09T11:00:00.000Z',
      },
    ]);

    expect(
      selectPending(db, 10, { now: new Date('2026-05-09T12:00:00.000Z') }).map((item) => item.external_id),
    ).toEqual(['backdated']);
  });

  it('selectPending drops a non-X item when both posted_at and fetched_at are older than the window', () => {
    const sourceId = insertSource(db, { kind: 'podcast', identifier: 'https://example.test/pod.xml' });
    upsertItems(db, sourceId, [
      {
        external_id: 'stale-fetch',
        body: 'old post fetched long ago, never scored',
        posted_at: '2026-05-01T00:00:00.000Z',
        fetched_at: '2026-05-01T00:00:00.000Z',
      },
    ]);

    expect(selectPending(db, 10, { now: new Date('2026-05-09T12:00:00.000Z') })).toEqual([]);
  });

  it('selectPending still gates X sources on posted_at (stale pinned post dropped despite recent fetch)', () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@pinned' });
    upsertItems(db, sourceId, [
      {
        external_id: 'pinned',
        body: 'old pinned tweet just re-fetched',
        posted_at: '2023-01-24T20:14:18.000Z',
        fetched_at: '2026-05-09T11:59:00.000Z',
      },
    ]);

    expect(selectPending(db, 10, { now: new Date('2026-05-09T12:00:00.000Z') })).toEqual([]);
  });

  it('selectPending honours an explicit maxPostAgeDays widening for outage recovery', () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    upsertItems(db, sourceId, [
      {
        external_id: 'aged-out',
        body: 'tweet from the outage window',
        posted_at: '2026-05-05T12:00:00.000Z',
        fetched_at: '2026-05-05T12:01:00.000Z',
      },
    ]);

    const now = new Date('2026-05-09T12:00:00.000Z');
    expect(selectPending(db, 10, { now, maxPostAgeDays: 3 }).map((i) => i.external_id)).toEqual([]);
    expect(selectPending(db, 10, { now, maxPostAgeDays: 30 }).map((i) => i.external_id)).toEqual(['aged-out']);
  });

  it('inserts a score row and moves a pending item to scored', () => {
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'item-1',
        body: 'Interesting item',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
    ]);
    const [{ id: itemId }] = selectPending(db, 1);

    const firstScoreId = insertScore(db, {
      item_id: itemId,
      score: 0.8,
      in_pool: true,
      recommendation: 'include',
      reason: 'High signal',
      model_used: 'test-model',
      tier: 1,
      scored_at: '2026-05-08T02:00:00.000Z',
    });
    const secondScoreId = insertScore(db, {
      item_id: itemId,
      score: 0.2,
      in_pool: false,
      recommendation: null,
      reason: null,
      model_used: 'test-model',
      tier: 2,
      scored_at: '2026-05-08T03:00:00.000Z',
    });

    const item = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(itemId) as { status: string };
    const scores = db.prepare('SELECT id, in_pool FROM feed_scores WHERE item_id = ? ORDER BY id ASC').all(itemId);

    expect(secondScoreId).toBeGreaterThan(firstScoreId);
    expect(item.status).toBe('scored');
    expect(scores).toEqual([
      { id: firstScoreId, in_pool: 1 },
      { id: secondScoreId, in_pool: 0 },
    ]);
  });

  it('inserts a score timestamp when scored_at is not provided', () => {
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'item-with-default-score-time',
        body: 'Needs timestamp',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
    ]);
    const [{ id: itemId }] = selectPending(db, 1);

    const scoreId = insertScore(db, {
      item_id: itemId,
      score: 0.7,
      in_pool: true,
      recommendation: 'include',
      reason: 'Timestamp owned by helper',
      model_used: 'test-model',
      tier: 1,
    });

    const score = db.prepare('SELECT scored_at FROM feed_scores WHERE id = ?').get(scoreId) as { scored_at: string };
    const item = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(itemId) as { status: string };

    expect(score.scored_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(score.scored_at))).toBe(false);
    expect(item.status).toBe('scored');
  });

  it('selects only the latest Tier 1 score per item for the daily pool', () => {
    const today = todayIsoDate();
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'rescored-in',
        body: 'Rescored in',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
    ]);
    const [{ id: itemId }] = selectPending(db, 1);

    insertScore(db, {
      item_id: itemId,
      score: 0.2,
      in_pool: true,
      recommendation: 'include',
      reason: 'Older score',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T01:00:00.000Z`,
    });
    const latestScoreId = insertScore(db, {
      item_id: itemId,
      score: 0.9,
      in_pool: true,
      recommendation: 'include',
      reason: 'Latest score',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T02:00:00.000Z`,
    });

    expect(
      selectInPoolToday(db, today).map((item) => ({ id: item.id, score_id: item.score_id, score: item.score })),
    ).toEqual([{ id: itemId, score_id: latestScoreId, score: 0.9 }]);
  });

  it('excludes an item when its latest Tier 1 score leaves the pool', () => {
    const today = todayIsoDate();
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'rescored-out',
        body: 'Rescored out',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
    ]);
    const [{ id: itemId }] = selectPending(db, 1);

    insertScore(db, {
      item_id: itemId,
      score: 0.9,
      in_pool: true,
      recommendation: 'include',
      reason: 'Older include',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T01:00:00.000Z`,
    });
    insertScore(db, {
      item_id: itemId,
      score: 0.1,
      in_pool: false,
      recommendation: 'skip',
      reason: 'Latest skip',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T02:00:00.000Z`,
    });

    expect(selectInPoolToday(db, today)).toEqual([]);
  });

  it('briefs only the latest current Tier 1 in-pool score for an item', () => {
    const today = todayIsoDate();
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'brief-current-score',
        body: 'Brief current score',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
    ]);
    const [{ id: itemId }] = selectPending(db, 1);

    const oldTierOneScoreId = insertScore(db, {
      item_id: itemId,
      score: 0.6,
      in_pool: true,
      recommendation: 'include',
      reason: 'Old Tier 1',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T01:00:00.000Z`,
    });
    const latestTierOneScoreId = insertScore(db, {
      item_id: itemId,
      score: 0.95,
      in_pool: true,
      recommendation: 'include',
      reason: 'Latest Tier 1',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T02:00:00.000Z`,
    });
    const tierTwoScoreId = insertScore(db, {
      item_id: itemId,
      score: 0.99,
      in_pool: true,
      recommendation: 'explore',
      reason: 'Tier 2',
      model_used: 'test-model',
      tier: 2,
      scored_at: `${today}T03:00:00.000Z`,
    });

    const briefingId = insertBriefing(db, {
      briefing_date: today,
      sent_at: `${today}T08:00:00.000Z`,
      content_md: '# Daily briefing',
      item_count: 1,
      exploration_count: 0,
    });
    markItemsBriefed(db, [itemId], briefingId);

    const scores = db
      .prepare('SELECT id, briefing_id FROM feed_scores WHERE item_id = ? ORDER BY id ASC')
      .all(itemId) as Array<{ id: number; briefing_id: number | null }>;
    const item = db.prepare('SELECT status FROM feed_items WHERE id = ?').get(itemId) as { status: string };

    expect(scores).toEqual([
      { id: oldTierOneScoreId, briefing_id: null },
      { id: latestTierOneScoreId, briefing_id: briefingId },
      { id: tierTwoScoreId, briefing_id: null },
    ]);
    expect(item.status).toBe('briefed');
    expect(selectRecentBriefings(db, 30)[0].item_ids).toEqual([itemId]);
  });

  it('round-trips in-pool scores through briefing creation and recent briefing lookup', () => {
    const today = todayIsoDate();
    const sourceId = createSource();
    upsertItems(db, sourceId, [
      {
        external_id: 'high',
        title: 'High',
        body: 'High score',
        fetched_at: '2026-05-08T01:00:00.000Z',
      },
      {
        external_id: 'low',
        title: 'Low',
        body: 'Low score',
        fetched_at: '2026-05-08T01:01:00.000Z',
      },
      {
        external_id: 'tier-two',
        title: 'Tier 2',
        body: 'Tier 2 exploration score',
        fetched_at: '2026-05-08T01:02:00.000Z',
      },
    ]);
    const [high, low, tierTwo] = selectPending(db, 3);
    insertScore(db, {
      item_id: high.id,
      score: 0.95,
      in_pool: true,
      recommendation: 'include',
      reason: 'Important',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T02:00:00.000Z`,
    });
    insertScore(db, {
      item_id: low.id,
      score: 0.1,
      in_pool: false,
      recommendation: 'skip',
      reason: 'Low signal',
      model_used: 'test-model',
      tier: 1,
      scored_at: `${today}T02:01:00.000Z`,
    });
    insertScore(db, {
      item_id: tierTwo.id,
      score: 0.99,
      in_pool: true,
      recommendation: 'explore',
      reason: 'Tier 2 should not enter the daily pool',
      model_used: 'test-model',
      tier: 2,
      scored_at: `${today}T02:02:00.000Z`,
    });

    const inPool = selectInPoolToday(db, today);
    expect(inPool.map((item) => item.id)).toEqual([high.id]);

    const briefingId = insertBriefing(db, {
      briefing_date: today,
      sent_at: `${today}T08:00:00.000Z`,
      channel_msg_ref: 'chat:msg-1',
      content_md: '# Daily briefing',
      item_count: 1,
      exploration_count: 0,
      silent: false,
    });
    markItemsBriefed(db, [high.id], briefingId);

    expect(selectInPoolToday(db, today)).toEqual([]);
    expect(selectRecentBriefings(db, 30)).toEqual([
      {
        id: briefingId,
        briefing_date: today,
        sent_at: `${today}T08:00:00.000Z`,
        channel_msg_ref: 'chat:msg-1',
        content_md: '# Daily briefing',
        item_count: 1,
        exploration_count: 0,
        silent: false,
        item_ids: [high.id],
      },
    ]);
  });
});

describe('selectEmitableBriefingItems', () => {
  function seedDb(): Database.Database {
    const db = new Database(':memory:');
    applyMigrations(db);
    return db;
  }

  const config = {
    silent_threshold: 3,
    max_post_age_days: 3,
    recent_briefings_lookback_days: 7,
    score_floor: 7.0,
  };
  const today = '2026-05-12';

  it('filters out items already in the last 7 briefings', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'fresh' });
    seedItem(db, { id: 2, source_id: 1, posted_at: '2026-05-12T09:00:00Z', body: 'old-news' });
    seedItem(db, { id: 3, source_id: 1, posted_at: '2026-05-12T10:00:00Z', body: 'fresh-2' });
    seedItem(db, { id: 4, source_id: 1, posted_at: '2026-05-12T11:00:00Z', body: 'fresh-3' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 2, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 3, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 4, score: 8.0, in_pool: true });

    insertBriefing(db, {
      briefing_date: '2026-05-11',
      sent_at: '2026-05-11T22:00:00Z',
      content_md: '# d',
      item_count: 1,
      exploration_count: 0,
      silent: false,
      operation_id: 'op-prev',
    });
    db.prepare(
      `UPDATE feed_scores SET briefing_id = (SELECT id FROM feed_briefings WHERE briefing_date='2026-05-11') WHERE item_id = 2`,
    ).run();

    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items.map((i) => i.item_id)).toEqual([1, 3, 4]);
    expect(result.excluded_by_dedup).toBe(1);
    expect(result.silent_reason).toBeNull();
  });

  it('carries the source category on emitable items so Tier 2 can enforce the channel quota (dual-track D2)', () => {
    const db = seedDb();
    seedSource(db, 1, 'rss', 'news-src', 'news');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'a' });
    seedItem(db, { id: 2, source_id: 1, posted_at: '2026-05-12T09:00:00Z', body: 'b' });
    seedItem(db, { id: 3, source_id: 1, posted_at: '2026-05-12T10:00:00Z', body: 'c' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 2, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 3, score: 8.0, in_pool: true });

    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items.map((i) => i.category)).toEqual(['news', 'news', 'news']);
  });

  it('returns silent_reason=no_new_value when no items pass all filters and fetchers healthy', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'a' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true });

    insertBriefing(db, {
      briefing_date: '2026-05-11',
      sent_at: '2026-05-11T22:00:00Z',
      content_md: '# d',
      item_count: 1,
      exploration_count: 0,
      silent: false,
      operation_id: 'op-prev',
    });
    db.prepare(
      `UPDATE feed_scores SET briefing_id = (SELECT id FROM feed_briefings WHERE briefing_date='2026-05-11') WHERE item_id = 1`,
    ).run();

    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toEqual([]);
    expect(result.silent_reason).toBe('no_new_value');
  });

  it('returns silent_reason=fetcher_degraded when at least one source is dead', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    db.prepare(`UPDATE feed_state SET last_fetch_status='dead' WHERE source_id=1`).run();
    const result = selectEmitableBriefingItems(db, today, config, { dead_sources: ['x_user:@a'], today_increment: 0 });
    expect(result.silent_reason).toBe('fetcher_degraded');
  });

  it('excludes items older than max_post_age_days', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-08T00:00:00Z', body: 'too-old' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true });
    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toEqual([]);
    expect(result.excluded_by_age).toBe(1);
  });

  it('excludes items below score_floor', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'low' });
    seedScore(db, { item_id: 1, score: 6.5, in_pool: true });
    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toEqual([]);
    expect(result.excluded_by_score).toBe(1);
  });

  it('returns silent_reason=below_threshold when emit-able count is below silent_threshold', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'one' });
    seedItem(db, { id: 2, source_id: 1, posted_at: '2026-05-12T09:00:00Z', body: 'two' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 2, score: 8.0, in_pool: true });

    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toHaveLength(2);
    expect(result.silent_reason).toBe('below_threshold');
  });

  it('does NOT set below_threshold once emit-able count reaches silent_threshold', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    for (const id of [1, 2, 3]) {
      seedItem(db, { id, source_id: 1, posted_at: `2026-05-12T0${id}:00:00Z`, body: `b${id}` });
      seedScore(db, { item_id: id, score: 8.0, in_pool: true });
    }
    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toHaveLength(3);
    expect(result.silent_reason).toBeNull();
  });

  it('treats silent_threshold<=1 as the legacy "size=0 only" behaviour (1 item still emits)', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'solo' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true });
    const result = selectEmitableBriefingItems(db, today, { ...config, silent_threshold: 1 }, healthy());
    expect(result.items).toHaveLength(1);
    expect(result.silent_reason).toBeNull();
  });

  it('returns no_new_value (not fetcher_degraded) on a content-dry day with no dead sources', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    const result = selectEmitableBriefingItems(db, today, config, { dead_sources: [], today_increment: 0 });
    expect(result.items).toEqual([]);
    expect(result.silent_reason).toBe('no_new_value');
  });

  it('drains an unbriefed in-pool item scored on a prior day within the window', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-11T20:00:00Z', body: 'stranded' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true, scored_at: '2026-05-11T21:00:00Z' });
    seedItem(db, { id: 2, source_id: 1, posted_at: '2026-05-12T08:00:00Z', body: 'today-a' });
    seedItem(db, { id: 3, source_id: 1, posted_at: '2026-05-12T09:00:00Z', body: 'today-b' });
    seedScore(db, { item_id: 2, score: 8.0, in_pool: true });
    seedScore(db, { item_id: 3, score: 8.0, in_pool: true });

    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items.map((i) => i.item_id).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(result.silent_reason).toBeNull();
  });

  it('does not re-admit a prior-day in-pool item that was later rescored out of pool', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-11T20:00:00Z', body: 'rescored-out' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true, scored_at: '2026-05-11T21:00:00Z' });
    seedScore(db, { item_id: 1, score: 2.0, in_pool: false, scored_at: '2026-05-12T08:00:00Z' });

    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toEqual([]);
  });

  it('does not drain a prior-day in-pool item older than the drain window', () => {
    const db = seedDb();
    seedSource(db, 1, 'x_user', '@a');
    seedItem(db, { id: 1, source_id: 1, posted_at: '2026-05-02T08:00:00Z', body: 'ancient' });
    seedScore(db, { item_id: 1, score: 8.0, in_pool: true, scored_at: '2026-05-02T09:00:00Z' });
    const result = selectEmitableBriefingItems(db, today, config, healthy());
    expect(result.items).toEqual([]);
  });

  function healthy() {
    return { dead_sources: [], today_increment: 100 };
  }
  function seedSource(db: Database.Database, id: number, kind: string, identifier: string, category?: string) {
    db.prepare(
      `INSERT INTO feed_sources (id, kind, identifier, category, weight, enabled, added_at) VALUES (?, ?, ?, ?, 1.0, 1, '2026-05-01T00:00:00Z')`,
    ).run(id, kind, identifier, category ?? null);
    db.prepare(`INSERT INTO feed_state (source_id, last_fetch_status) VALUES (?, 'ok')`).run(id);
  }
  function seedItem(db: Database.Database, args: { id: number; source_id: number; posted_at: string; body: string }) {
    db.prepare(
      `INSERT INTO feed_items (id, source_id, external_id, body, posted_at, fetched_at, status) VALUES (?, ?, ?, ?, ?, '2026-05-12T07:00:00Z', 'scored')`,
    ).run(args.id, args.source_id, `ext-${args.id}`, args.body, args.posted_at);
  }
  function seedScore(
    db: Database.Database,
    args: {
      item_id: number;
      score: number;
      in_pool: boolean;
      scored_at?: string;
    },
  ) {
    db.prepare(
      `INSERT INTO feed_scores (item_id, score, in_pool, model_used, tier, scored_at) VALUES (?, ?, ?, 'codex/gpt-5.5', 1, ?)`,
    ).run(args.item_id, args.score, args.in_pool ? 1 : 0, args.scored_at ?? '2026-05-12T08:00:00Z');
  }
});

describe('computeFeedFetcherHealth', () => {
  function seedDb(): Database.Database {
    const db = new Database(':memory:');
    applyMigrations(db);
    return db;
  }
  function seedDeadSource(db: Database.Database, id: number, identifier: string, consecutiveFails: number) {
    db.prepare(
      `INSERT INTO feed_sources (id, kind, identifier, weight, enabled, added_at) VALUES (?, 'podcast', ?, 1.0, 1, '2026-05-01T00:00:00Z')`,
    ).run(id, identifier);
    db.prepare(`INSERT INTO feed_state (source_id, last_fetch_status, consecutive_fails) VALUES (?, 'dead', ?)`).run(
      id,
      consecutiveFails,
    );
  }

  it('counts a freshly-dead source but ignores a chronic-dead one', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    seedDeadSource(db, 1, 'https://fresh.example/feed.xml', 5);
    seedDeadSource(db, 2, 'https://chronic.example/404.xml', 60);

    const health = computeFeedFetcherHealth(db, '2026-06-12');
    expect(health.dead_sources).toEqual(['podcast:https://fresh.example/feed.xml']);
    db.close();
  });

  it('ignores a terminally-disabled source even when its consecutive_fails sits inside the freshly-dead band', () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    db.prepare(
      `INSERT INTO feed_sources (id, kind, identifier, weight, enabled, added_at) VALUES (1, 'rss', 'https://disabled.example/404.xml', 1.0, 0, '2026-05-01T00:00:00Z')`,
    ).run();
    db.prepare(`INSERT INTO feed_state (source_id, last_fetch_status, consecutive_fails) VALUES (1, 'dead', ?)`).run(
      TERMINAL_CONFIRM_THRESHOLD,
    );

    const health = computeFeedFetcherHealth(db, '2026-06-12');
    expect(health.dead_sources).toEqual([]);
    db.close();
  });

  it('counts today increment from feed_items fetched on the given date', () => {
    const db = seedDb();
    db.prepare(
      `INSERT INTO feed_sources (id, kind, identifier, weight, enabled, added_at) VALUES (1, 'rss', 'r', 1.0, 1, '2026-05-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO feed_items (source_id, external_id, body, fetched_at, status) VALUES (1, 'a', 'b', '2026-06-12T05:00:00Z', 'pending')`,
    ).run();
    db.prepare(
      `INSERT INTO feed_items (source_id, external_id, body, fetched_at, status) VALUES (1, 'c', 'd', '2026-06-11T05:00:00Z', 'pending')`,
    ).run();

    const health = computeFeedFetcherHealth(db, '2026-06-12');
    expect(health.today_increment).toBe(1);
    expect(health.dead_sources).toEqual([]);
    db.close();
  });
});
