import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeFeedDb, openFeedDb } from './db.js';
import { insertSource, selectPending, upsertItems } from './queries.js';
import { countScorerEligiblePending, runFeedExpirySweep } from './expiry.js';

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;

const NOW = new Date('2026-06-12T12:00:00.000Z');

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-expiry-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function source(opts: { identifier: string; enabled: boolean; kind?: 'rss' | 'x_user' }): number {
  return insertSource(db, {
    kind: opts.kind ?? 'rss',
    identifier: opts.identifier,
    display_name: opts.identifier,
    category: 'research',
    weight: 1,
    enabled: opts.enabled,
  });
}

function addItem(
  sourceId: number,
  externalId: string,
  postedAt: string | null,
  fetchedAt = '2026-06-12T11:00:00.000Z',
): void {
  upsertItems(db, sourceId, [
    {
      external_id: externalId,
      body: `body ${externalId}`,
      posted_at: postedAt,
      fetched_at: fetchedAt,
    },
  ]);
}

function statusOf(externalId: string): string {
  const row = db.prepare('SELECT status FROM feed_items WHERE external_id = ?').get(externalId) as { status: string };
  return row.status;
}

describe('runFeedExpirySweep', () => {
  it('expires pending items on a disabled source', () => {
    const disabled = source({ identifier: 'disabled', enabled: false });
    addItem(disabled, 'd1', '2026-06-12T10:00:00.000Z');

    const result = runFeedExpirySweep(db, { now: NOW });

    expect(result.disabledSourceExpired).toBe(1);
    expect(result.ageExpired).toBe(0);
    expect(statusOf('d1')).toBe('expired');
  });

  it('expires an rss item only when BOTH posted_at and fetched_at aged out (post-H8 predicate)', () => {
    const enabled = source({ identifier: 'enabled', enabled: true });
    addItem(enabled, 'old-fresh-fetch', '2026-06-01T00:00:00.000Z', '2026-06-12T06:00:00.000Z');
    addItem(enabled, 'old-old-fetch', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
    addItem(enabled, 'fresh', '2026-06-12T06:00:00.000Z', '2026-06-12T06:00:00.000Z');

    const result = runFeedExpirySweep(db, { now: NOW, maxPostAgeDays: 3 });

    expect(result.ageExpired).toBe(1);
    expect(statusOf('old-old-fetch')).toBe('expired');
    expect(statusOf('old-fresh-fetch')).toBe('pending');
    expect(statusOf('fresh')).toBe('pending');
  });

  it('expires an X item on posted_at alone (X has no fetched_at fallback)', () => {
    const x = source({ identifier: 'someuser', enabled: true, kind: 'x_user' });
    addItem(x, 'pinned', '2026-06-01T00:00:00.000Z', '2026-06-12T11:00:00.000Z');
    addItem(x, 'recent', '2026-06-12T06:00:00.000Z', '2026-06-12T11:00:00.000Z');

    const result = runFeedExpirySweep(db, { now: NOW, maxPostAgeDays: 3 });

    expect(result.ageExpired).toBe(1);
    expect(statusOf('pinned')).toBe('expired');
    expect(statusOf('recent')).toBe('pending');
  });

  it('never age-expires NULL or unparseable posted_at (selectPending keeps them visible)', () => {
    const enabled = source({ identifier: 'enabled', enabled: true });
    addItem(enabled, 'nulldate', null, '2026-06-01T00:00:00.000Z');
    addItem(enabled, 'rfc822', 'Mon, 01 Jun 2026 00:00:00 +0000', '2026-06-01T00:00:00.000Z');

    const result = runFeedExpirySweep(db, { now: NOW, maxPostAgeDays: 3 });

    expect(result.ageExpired).toBe(0);
    expect(statusOf('nulldate')).toBe('pending');
    expect(statusOf('rfc822')).toBe('pending');
  });

  it('leaves already-scored / briefed rows untouched', () => {
    const enabled = source({ identifier: 'enabled', enabled: true });
    addItem(enabled, 'old-scored', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
    db.prepare("UPDATE feed_items SET status = 'scored' WHERE external_id = 'old-scored'").run();

    const result = runFeedExpirySweep(db, { now: NOW, maxPostAgeDays: 3 });

    expect(result.ageExpired).toBe(0);
    expect(statusOf('old-scored')).toBe('scored');
  });

  it('is idempotent — a second sweep flips nothing', () => {
    const disabled = source({ identifier: 'disabled', enabled: false });
    addItem(disabled, 'd1', '2026-06-12T10:00:00.000Z');

    runFeedExpirySweep(db, { now: NOW });
    const second = runFeedExpirySweep(db, { now: NOW });

    expect(second.disabledSourceExpired).toBe(0);
    expect(second.ageExpired).toBe(0);
  });
});

describe('countScorerEligiblePending', () => {
  it('matches selectPending exactly across a mixed queue', () => {
    const enabled = source({ identifier: 'enabled', enabled: true });
    const disabled = source({ identifier: 'disabled', enabled: false });

    addItem(enabled, 'fresh', '2026-06-12T06:00:00.000Z');
    addItem(enabled, 'nulldate', null);
    addItem(enabled, 'old-fresh-fetch', '2026-06-01T00:00:00.000Z');
    addItem(enabled, 'old-old-fetch', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');
    addItem(disabled, 'd1', '2026-06-12T06:00:00.000Z');

    const eligible = countScorerEligiblePending(db, { now: NOW, maxPostAgeDays: 3 });
    const selected = selectPending(db, 100, { now: NOW, maxPostAgeDays: 3 });

    expect(eligible).toBe(selected.length);
    expect(eligible).toBe(3);
  });

  it('drops the raw pending total after a sweep while eligible stays stable', () => {
    const enabled = source({ identifier: 'enabled', enabled: true });
    addItem(enabled, 'fresh', '2026-06-12T06:00:00.000Z');
    addItem(enabled, 'old-old-fetch', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z');

    expect(countScorerEligiblePending(db, { now: NOW, maxPostAgeDays: 3 })).toBe(1);
    runFeedExpirySweep(db, { now: NOW, maxPostAgeDays: 3 });
    expect(countScorerEligiblePending(db, { now: NOW, maxPostAgeDays: 3 })).toBe(1);
    const rawPending = db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE status = 'pending'").get() as {
      n: number;
    };
    expect(rawPending.n).toBe(1);
  });
});
