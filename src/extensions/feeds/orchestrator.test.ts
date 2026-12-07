import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/util/backoff.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/util/backoff.js')>('../../shared/util/backoff.js');
  return {
    ...actual,
    isNetworkAvailable: async () => true,
  };
});

const capabilityState = vi.hoisted(() => ({ unavailable: new Set<string>(), recordRuntimeEvent: vi.fn() }));
vi.mock('../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/config.js')>()),
  UNAVAILABLE_CAPABILITIES: capabilityState.unavailable,
}));
vi.mock('../../shared/db/runtime-events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/db/runtime-events.js')>()),
  recordRuntimeEvent: capabilityState.recordRuntimeEvent,
}));

import { isDueForFetch, recordFetchFailure, TERMINAL_CONFIRM_THRESHOLD } from './backoff.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { resetXSkipReportForTest, tickFetchers } from './orchestrator.js';
import { insertSource } from './queries.js';
import { log } from '../../shared/log.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;

const NOW = new Date(2026, 4, 8, 12, 0, 0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-orchestrator-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function localDate(hour: number): Date {
  return new Date(2026, 4, 8, hour, 0, 0);
}

function deferSource(sourceId: number): void {
  db.prepare(
    `
      INSERT INTO feed_state (
        source_id,
        last_fetch_status,
        consecutive_fails,
        next_fetch_at
      )
      VALUES (?, 'ok', 0, ?)
    `,
  ).run(sourceId, new Date(NOW.getTime() + 60 * 60_000).toISOString());
}

describe('feed fetch orchestrator', () => {
  it('retries only the selected failed source outside its schedule without resetting failures', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://retry.test/rss' });
    insertSource(db, { kind: 'rss', identifier: 'https://other.test/rss' });
    for (let i = 0; i < 5; i++) recordFetchFailure(db, sourceId, new Error('ECONNRESET'));
    const rss = vi.fn(async () => {
      expect(db.prepare('SELECT consecutive_fails FROM feed_state WHERE source_id=?').get(sourceId)).toMatchObject({
        consecutive_fails: 5,
      });
      recordFetchFailure(db, sourceId, new Error('still failing'));
      throw new Error('still failing');
    });
    const onStart = vi.fn(async () => {});
    expect(
      await tickFetchers(db, {
        rss,
        now: localDate(2),
        manualRetry: { sourceId, onStart },
      }),
    ).toBe('failed');
    expect(rss).toHaveBeenCalledExactlyOnceWith(db, sourceId);
    expect(onStart).toHaveBeenCalledOnce();
    expect(
      db.prepare('SELECT consecutive_fails, last_fetch_status FROM feed_state WHERE source_id=?').get(sourceId),
    ).toMatchObject({ consecutive_fails: 6, last_fetch_status: 'dead' });
  });

  it('rejects absent failure state and disabled sources without fetching', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://retry.test/rss' });
    const rss = vi.fn();
    const manualRetry = { sourceId, onStart: vi.fn() };
    expect(await tickFetchers(db, { rss, manualRetry })).toBe('unavailable');
    db.prepare('UPDATE feed_sources SET enabled=0 WHERE id=?').run(sourceId);
    expect(await tickFetchers(db, { rss, manualRetry })).toBe('disabled');
    expect(rss).not.toHaveBeenCalled();
    expect(manualRetry.onStart).not.toHaveBeenCalled();
  });

  describe('on a deployment without X scraping', () => {
    beforeEach(() => {
      capabilityState.unavailable.add('x_scrape');
      resetXSkipReportForTest();
    });
    afterEach(() => {
      capabilityState.unavailable.clear();
      capabilityState.recordRuntimeEvent.mockReset();
    });

    it('skips X sources without recording failures, reports once, and still fetches other kinds', async () => {
      const xSource = insertSource(db, { kind: 'x_user', identifier: 'someone' });
      const rssSource = insertSource(db, { kind: 'rss', identifier: 'https://feed.test/rss' });
      const x = vi.fn();
      const rss = vi.fn(async () => ({ inserted: 0, notModified: true }));

      await tickFetchers(db, { x, rss, now: localDate(12) });
      await tickFetchers(db, { x, rss, now: localDate(12) });

      expect(x).not.toHaveBeenCalled();
      expect(rss).toHaveBeenCalledWith(db, rssSource);
      expect(db.prepare('SELECT consecutive_fails FROM feed_state WHERE source_id=?').get(xSource)).toBeUndefined();
      expect(capabilityState.recordRuntimeEvent).toHaveBeenCalledOnce();
      expect(capabilityState.recordRuntimeEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          detail: expect.objectContaining({ capability: 'x_scrape', entryPoint: 'feeds.tick' }),
        }),
      );
    });

    it('answers a manual retry of an X source with capability-unavailable', async () => {
      const sourceId = insertSource(db, { kind: 'x_list', identifier: '123' });
      const x = vi.fn();
      const manualRetry = { sourceId, onStart: vi.fn() };

      expect(await tickFetchers(db, { x, manualRetry })).toBe('capability-unavailable');
      expect(x).not.toHaveBeenCalled();
      expect(manualRetry.onStart).not.toHaveBeenCalled();
    });
  });

  it('serializes manual attempts with an active scheduled fetch', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://retry.test/rss' });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const rss = vi.fn(async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { inserted: 0, notModified: true };
    });
    const scheduled = tickFetchers(db, { rss, now: localDate(12) });
    await started;
    const manualRetry = { sourceId, onStart: vi.fn() };
    expect(await tickFetchers(db, { rss, manualRetry })).toBe('busy');
    release();
    await scheduled;
    expect(rss).toHaveBeenCalledOnce();
    await tickFetchers(db, { rss: vi.fn(), now: localDate(12) });
  });

  it('does not accept an offline manual attempt', async () => {
    const onStart = vi.fn();
    expect(
      await tickFetchers(db, {
        networkProbe: async () => false,
        manualRetry: { sourceId: 1, onStart },
      }),
    ).toBe('offline');
    expect(onStart).not.toHaveBeenCalled();
  });

  it('holds the source lock until the result edit finishes and releases it even when editing fails', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://retry.test/rss' });
    recordFetchFailure(db, sourceId, new Error('first failure'));
    let rejectEdit!: (error: Error) => void;
    let entered!: () => void;
    const editing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const rss = vi.fn(async () => {
      recordFetchFailure(db, sourceId, new Error('retry failure'));
      throw new Error('retry failure');
    });
    const manualRetry = {
      sourceId,
      onStart: vi.fn(),
      onFinish: async () => {
        entered();
        await new Promise<void>((_resolve, reject) => {
          rejectEdit = reject;
        });
      },
    };
    const first = tickFetchers(db, { rss, manualRetry });
    const observed = expect(first).rejects.toThrow('edit failed');
    await editing;
    expect(await tickFetchers(db, { rss, manualRetry: { sourceId, onStart: vi.fn() } })).toBe('busy');
    expect(rss).toHaveBeenCalledOnce();
    rejectEdit(new Error('edit failed'));
    await observed;
    expect(await tickFetchers(db, { rss, manualRetry: { sourceId, onStart: vi.fn() } })).toBe('failed');
    expect(rss).toHaveBeenCalledTimes(2);
  });

  it('only invokes fetchers for due sources', async () => {
    const xUserId = insertSource(db, { kind: 'x_user', identifier: '@alice' });
    const rssId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    deferSource(rssId);

    const x = vi.fn().mockResolvedValue({ inserted: 0, cursor: null });
    const rss = vi.fn().mockResolvedValue({ inserted: 0, notModified: true });

    await tickFetchers(db, {
      x,
      rss,
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(x).toHaveBeenCalledOnce();
    expect(x).toHaveBeenCalledWith(db, xUserId);
    expect(rss).not.toHaveBeenCalled();
  });

  it('respects awake hours while still allowing podcast sources to run', async () => {
    insertSource(db, { kind: 'x_user', identifier: '@alice' });
    insertSource(db, { kind: 'x_list', identifier: '12345' });
    insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    const podcastId = insertSource(db, { kind: 'podcast', identifier: 'https://example.test/podcast.xml' });

    const x = vi.fn().mockResolvedValue({ inserted: 0, cursor: null });
    const rss = vi.fn().mockResolvedValue({ inserted: 0, notModified: true });
    const podcast = vi.fn().mockResolvedValue({ inserted: 0 });

    await tickFetchers(db, {
      x,
      rss,
      jina: vi.fn(),
      podcast,
      now: localDate(3),
      awakeHours: { start: 8, end: 23 },
    });

    expect(x).not.toHaveBeenCalled();
    expect(rss).not.toHaveBeenCalled();
    expect(podcast).toHaveBeenCalledOnce();
    expect(podcast).toHaveBeenCalledWith(db, podcastId);
  });

  it('does not invoke disabled sources', async () => {
    insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml', enabled: false });
    const rss = vi.fn().mockResolvedValue({ inserted: 0, notModified: true });

    await tickFetchers(db, {
      x: vi.fn(),
      rss,
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(rss).not.toHaveBeenCalled();
  });

  it('continues to later sources when one fetcher fails', async () => {
    const xUserId = insertSource(db, { kind: 'x_user', identifier: '@alice' });
    const rssId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const x = vi.fn().mockRejectedValue(new Error('x outage'));
    const rss = vi.fn().mockResolvedValue({ inserted: 0, notModified: true });

    await tickFetchers(db, {
      x,
      rss,
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(x).toHaveBeenCalledWith(db, xUserId);
    expect(rss).toHaveBeenCalledWith(db, rssId);
    warn.mockRestore();
  });

  it('routes x_list sources through the X fetcher', async () => {
    const xListId = insertSource(db, { kind: 'x_list', identifier: '12345' });
    const x = vi.fn().mockResolvedValue({ inserted: 0, cursor: null });

    await tickFetchers(db, {
      x,
      rss: vi.fn(),
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(x).toHaveBeenCalledOnce();
    expect(x).toHaveBeenCalledWith(db, xListId);
  });

  it('routes x_home sources through the X fetcher', async () => {
    const homeId = insertSource(db, { kind: 'x_home', identifier: 'home' });
    const x = vi.fn().mockResolvedValue({ inserted: 0, cursor: null });

    await tickFetchers(db, {
      x,
      rss: vi.fn(),
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(x).toHaveBeenCalledOnce();
    expect(x).toHaveBeenCalledWith(db, homeId);
  });

  it('does not run Jina profile fetches from the generic per-source loop', async () => {
    insertSource(db, { kind: 'x_user', identifier: '@alice' });
    const x = vi.fn().mockResolvedValue({ inserted: 0, cursor: null });
    const jina = vi.fn().mockResolvedValue({ changed: false, hash: 'hash-1' });

    await tickFetchers(db, {
      x,
      rss: vi.fn(),
      jina,
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(x).toHaveBeenCalledOnce();
    expect(jina).not.toHaveBeenCalled();
  });

  it('fires onDeadTransition exactly once when a source crosses the threshold', async () => {
    const xUserId = insertSource(db, { kind: 'x_user', identifier: '@alice' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const x = vi.fn().mockImplementation((db, sourceId) => {
      recordFetchFailure(db, sourceId, new Error('outage'));
      return Promise.reject(new Error('outage'));
    });
    const onDeadTransition = vi.fn();

    for (let attempt = 0; attempt < 5; attempt++) {
      db.prepare('UPDATE feed_state SET next_fetch_at=NULL WHERE source_id=?').run(xUserId);
      await tickFetchers(db, {
        x,
        rss: vi.fn(),
        jina: vi.fn(),
        podcast: vi.fn(),
        now: localDate(12),
        onDeadTransition,
      });
    }

    expect(x).toHaveBeenCalledTimes(5);
    expect(onDeadTransition).toHaveBeenCalledTimes(1);
    expect(onDeadTransition).toHaveBeenCalledWith(xUserId);
    warn.mockRestore();
  });

  it('does not refire onDeadTransition on subsequent failures while already dead', async () => {
    const xUserId = insertSource(db, { kind: 'x_user', identifier: '@alice' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    db.prepare(
      `INSERT INTO feed_state (source_id, last_fetch_at, last_fetch_status, last_fetch_error, consecutive_fails, next_fetch_at)
       VALUES (?, ?, 'dead', 'prior outage', 5, NULL)`,
    ).run(xUserId, localDate(11).toISOString());
    const x = vi.fn().mockImplementation((db, sourceId) => {
      recordFetchFailure(db, sourceId, new Error('still down'));
      return Promise.reject(new Error('still down'));
    });
    const onDeadTransition = vi.fn();

    await tickFetchers(db, {
      x,
      rss: vi.fn(),
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
      onDeadTransition,
    });

    expect(x).toHaveBeenCalledTimes(1);
    expect(onDeadTransition).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('isolates onDeadTransition errors from the rest of the tick', async () => {
    insertSource(db, { kind: 'x_user', identifier: '@alice' });
    insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const x = vi.fn().mockImplementation((db, sourceId) => {
      for (let i = 0; i < 5; i++) recordFetchFailure(db, sourceId, new Error('outage'));
      return Promise.reject(new Error('outage'));
    });
    const rss = vi.fn().mockResolvedValue({ inserted: 0, notModified: true });
    const onDeadTransition = vi.fn().mockImplementation(() => {
      throw new Error('alert delivery failed');
    });

    await tickFetchers(db, {
      x,
      rss,
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
      onDeadTransition,
    });

    expect(onDeadTransition).toHaveBeenCalledTimes(1);
    expect(rss).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('fires onDeadTransition on the terminal-404 dead edge (2026-07 missed-alert fix)', async () => {
    const rssId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/dead-feed.xml' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const rss = vi.fn().mockImplementation((db, sourceId) => {
      recordFetchFailure(db, sourceId, new Error('HTTP 404'));
      return Promise.reject(new Error('HTTP 404'));
    });
    const onDeadTransition = vi.fn();

    for (let attempt = 0; attempt < TERMINAL_CONFIRM_THRESHOLD; attempt++) {
      db.prepare('UPDATE feed_state SET next_fetch_at=NULL WHERE source_id=?').run(rssId);
      await tickFetchers(db, {
        x: vi.fn(),
        rss,
        jina: vi.fn(),
        podcast: vi.fn(),
        now: localDate(12),
        onDeadTransition,
      });
    }

    expect(rss).toHaveBeenCalledTimes(TERMINAL_CONFIRM_THRESHOLD);
    expect(onDeadTransition).toHaveBeenCalledTimes(1);
    expect(onDeadTransition).toHaveBeenCalledWith(rssId);
    const row = db.prepare('SELECT enabled FROM feed_sources WHERE id = ?').get(rssId) as { enabled: number };
    expect(row.enabled).toBe(0);
    warn.mockRestore();
  });

  it('fires onDeadTransition when a soft-failure burst overshoots the threshold before a real failure flips it dead (2026-07 missed-alert fix)', async () => {
    const xUserId = insertSource(db, { kind: 'x_user', identifier: '@alice' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const onDeadTransition = vi.fn();

    const x = vi.fn().mockImplementation((db, sourceId) => {
      recordFetchFailure(db, sourceId, Object.assign(new Error('Target closed'), { name: 'TargetClosedError' }));
      return Promise.reject(new Error('Target closed'));
    });

    for (let attempt = 0; attempt < 6; attempt++) {
      db.prepare('UPDATE feed_state SET next_fetch_at=NULL WHERE source_id=?').run(xUserId);
      await tickFetchers(db, {
        x,
        rss: vi.fn(),
        jina: vi.fn(),
        podcast: vi.fn(),
        now: localDate(12),
        onDeadTransition,
      });
    }
    expect(onDeadTransition).not.toHaveBeenCalled();
    expect(
      db.prepare('SELECT last_fetch_status, consecutive_fails FROM feed_state WHERE source_id = ?').get(xUserId),
    ).toMatchObject({ last_fetch_status: 'retry', consecutive_fails: 6 });

    const xReal = vi.fn().mockImplementation((db, sourceId) => {
      const authError = new Error(
        'X GraphQL Playwright runner is not configured: set NANOCLAW_X_STORAGE_STATE to an authenticated X storage-state JSON file',
      );
      recordFetchFailure(db, sourceId, authError);
      return Promise.reject(authError);
    });
    db.prepare('UPDATE feed_state SET next_fetch_at=NULL WHERE source_id=?').run(xUserId);
    await tickFetchers(db, {
      x: xReal,
      rss: vi.fn(),
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
      onDeadTransition,
    });

    expect(onDeadTransition).toHaveBeenCalledTimes(1);
    expect(onDeadTransition).toHaveBeenCalledWith(xUserId);
    expect(
      db.prepare('SELECT last_fetch_status, consecutive_fails FROM feed_state WHERE source_id = ?').get(xUserId),
    ).toMatchObject({ last_fetch_status: 'dead', consecutive_fails: 7 });
    warn.mockRestore();
  });

  it('leaves due-state ownership to individual fetchers', async () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://example.test/feed.xml' });
    const rss = vi.fn().mockResolvedValue({ inserted: 0, notModified: true });

    await tickFetchers(db, {
      x: vi.fn(),
      rss,
      jina: vi.fn(),
      podcast: vi.fn(),
      now: localDate(12),
    });

    expect(rss).toHaveBeenCalledWith(db, sourceId);
    expect(isDueForFetch(db, sourceId)).toBe(true);
  });
});
