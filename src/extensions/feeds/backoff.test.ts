import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifyFetchFailure,
  DEAD_FAIL_THRESHOLD,
  DEAD_RETRY_INTERVAL_MS,
  defaultMinIntervalSecondsForKind,
  isDueForFetch,
  recordFetchFailure,
  recordFetchSuccess,
  TERMINAL_CONFIRM_THRESHOLD,
} from './backoff.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { insertSource } from './queries.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;
let sourceId: number;

const NOW = new Date('2026-05-08T12:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-backoff-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
  sourceId = insertSource(db, {
    kind: 'rss',
    identifier: 'https://example.test/feed.xml',
  });
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function stateRow(): Record<string, unknown> {
  return db.prepare('SELECT * FROM feed_state WHERE source_id = ?').get(sourceId) as Record<string, unknown>;
}

describe('feed fetch backoff helpers', () => {
  it('records a successful fetch by upserting ok state and cursor', () => {
    recordFetchSuccess(db, sourceId, 'cursor-1');

    expect(stateRow()).toMatchObject({
      source_id: sourceId,
      last_cursor: 'cursor-1',
      last_fetch_at: NOW.toISOString(),
      last_fetch_status: 'ok',
      last_fetch_error: null,
      consecutive_fails: 0,
      next_fetch_at: null,
    });
  });

  it('allows a successful fetch to clear the cursor to null', () => {
    recordFetchSuccess(db, sourceId, 'cursor-1');

    recordFetchSuccess(db, sourceId, null);

    expect(stateRow()).toMatchObject({
      last_cursor: null,
      last_fetch_status: 'ok',
      consecutive_fails: 0,
    });
  });

  it('records a failed fetch with retry status and exponential next_fetch_at', () => {
    recordFetchFailure(db, sourceId, 'temporary outage');

    expect(stateRow()).toMatchObject({
      last_fetch_at: NOW.toISOString(),
      last_fetch_status: 'retry',
      last_fetch_error: 'temporary outage',
      consecutive_fails: 1,
      next_fetch_at: new Date(NOW.getTime() + 12 * 60_000).toISOString(),
    });
  });

  it('marks a source dead after five consecutive failures with a 24h retry floor', () => {
    for (let i = 0; i < 5; i++) {
      recordFetchFailure(db, sourceId, `failure-${i + 1}`);
    }

    expect(stateRow()).toMatchObject({
      last_fetch_status: 'dead',
      last_fetch_error: 'failure-5',
      consecutive_fails: 5,
      next_fetch_at: new Date(NOW.getTime() + DEAD_RETRY_INTERVAL_MS).toISOString(),
    });
  });

  it('keeps the 24h floor on additional failures while already dead', () => {
    for (let i = 0; i < 11; i++) {
      recordFetchFailure(db, sourceId, `failure-${i + 1}`);
    }

    expect(stateRow()).toMatchObject({
      last_fetch_status: 'dead',
      consecutive_fails: 11,
      next_fetch_at: new Date(NOW.getTime() + DEAD_RETRY_INTERVAL_MS).toISOString(),
    });
  });

  it('returns becameDead=true exactly on the threshold-crossing failure', () => {
    for (let i = 0; i < 4; i++) {
      const result = recordFetchFailure(db, sourceId, `failure-${i + 1}`);
      expect(result).toMatchObject({ status: 'retry', becameDead: false });
    }

    const crossing = recordFetchFailure(db, sourceId, 'failure-5');
    expect(crossing).toMatchObject({ status: 'dead', consecutive_fails: 5, becameDead: true });

    const followup = recordFetchFailure(db, sourceId, 'failure-6');
    expect(followup).toMatchObject({ status: 'dead', consecutive_fails: 6, becameDead: false });
  });

  it('preserves cursor and source-specific state on failure', () => {
    recordFetchSuccess(db, sourceId, 'cursor-1');
    db.prepare('UPDATE feed_state SET last_modified = ?, jina_profile_hash = ? WHERE source_id = ?').run(
      'etag-1',
      'hash-1',
      sourceId,
    );

    recordFetchFailure(db, sourceId, 'temporary outage');

    expect(stateRow()).toMatchObject({
      last_cursor: 'cursor-1',
      last_modified: 'etag-1',
      jina_profile_hash: 'hash-1',
      last_fetch_status: 'retry',
      consecutive_fails: 1,
    });
  });

  it('clears previous error and backoff after success', () => {
    recordFetchFailure(db, sourceId, 'temporary outage');

    recordFetchSuccess(db, sourceId, 'cursor-2');

    expect(stateRow()).toMatchObject({
      last_cursor: 'cursor-2',
      last_fetch_status: 'ok',
      last_fetch_error: null,
      consecutive_fails: 0,
      next_fetch_at: null,
    });
  });

  it('reports a source due when it has no state row', () => {
    expect(isDueForFetch(db, sourceId)).toBe(true);
  });

  it('reports a retry source due only after the backoff window expires', () => {
    recordFetchFailure(db, sourceId, 'temporary outage');

    expect(isDueForFetch(db, sourceId)).toBe(false);

    vi.setSystemTime(new Date(NOW.getTime() + 12 * 60_000));

    expect(isDueForFetch(db, sourceId)).toBe(true);
  });

  it('reports a source due when next_fetch_at is null and there is no per-source throttle', () => {
    db.prepare('UPDATE feed_sources SET min_interval_seconds = NULL WHERE id = ?').run(sourceId);
    recordFetchSuccess(db, sourceId, 'cursor-1');

    expect(isDueForFetch(db, sourceId)).toBe(true);
  });

  it('throttles ok sources to at least min_interval_seconds between fetches', () => {
    const minInterval = 1800;
    db.prepare('UPDATE feed_sources SET min_interval_seconds = ? WHERE id = ?').run(minInterval, sourceId);
    recordFetchSuccess(db, sourceId, 'cursor-1');

    vi.setSystemTime(new Date(NOW.getTime() + (minInterval - 1) * 1000));
    expect(isDueForFetch(db, sourceId)).toBe(false);

    vi.setSystemTime(new Date(NOW.getTime() + minInterval * 1000));
    expect(isDueForFetch(db, sourceId)).toBe(true);
  });

  it('captures error.cause and code when recording a wrapped fetch failure', () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND rss.example.test'), {
      code: 'ENOTFOUND',
    });
    const err = Object.assign(new TypeError('fetch failed'), { cause });
    recordFetchFailure(db, sourceId, err);

    expect(stateRow().last_fetch_error).toBe('fetch failed: ENOTFOUND getaddrinfo ENOTFOUND rss.example.test');
  });

  it('keeps a dead source out of the schedule until DEAD_RETRY_INTERVAL_MS passes', () => {
    for (let i = 0; i < 5; i++) {
      recordFetchFailure(db, sourceId, `failure-${i + 1}`);
    }

    vi.setSystemTime(new Date(NOW.getTime() + DEAD_RETRY_INTERVAL_MS - 60_000));
    expect(isDueForFetch(db, sourceId)).toBe(false);

    vi.setSystemTime(new Date(NOW.getTime() + DEAD_RETRY_INTERVAL_MS));
    expect(isDueForFetch(db, sourceId)).toBe(true);
  });
});

describe('transient Playwright failures stay soft (2026-06-12 false dead-alert flap)', () => {
  const TRANSIENT_ERRORS: Array<{ label: string; error: unknown }> = [
    {
      label: 'TargetClosedError by name',
      error: Object.assign(new Error('Target closed'), { name: 'TargetClosedError' }),
    },
    {
      label: 'page.goto TimeoutError by name',
      error: Object.assign(new Error('Timeout 30000ms exceeded'), { name: 'TimeoutError' }),
    },
    { label: 'timeline-not-observed message', error: new Error('X GraphQL timeline response was not observed') },
    {
      label: 'timeline-not-usable message',
      error: new Error('X GraphQL timeline responses were not usable: 2 matching response(s) yielded no tweets'),
    },
  ];

  it.each(TRANSIENT_ERRORS)('classifies $label as soft', ({ error }) => {
    expect(classifyFetchFailure(error)).toBe('soft');
  });

  it('does not flip a source to dead even past the threshold on a soft burst', () => {
    for (let i = 0; i < DEAD_FAIL_THRESHOLD * 2; i++) {
      const sample = TRANSIENT_ERRORS[i % TRANSIENT_ERRORS.length]!.error;
      const result = recordFetchFailure(db, sourceId, sample);
      expect(result.status).toBe('retry');
      expect(result.becameDead).toBe(false);
    }

    expect(stateRow()).toMatchObject({
      last_fetch_status: 'retry',
      consecutive_fails: DEAD_FAIL_THRESHOLD * 2,
    });
  });

  it('does not classify an HTTP-layer AbortSignal.timeout() DOMException as soft (2026-07 hung-upstream fix)', () => {
    const domExceptionShapedTimeout = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });
    expect(classifyFetchFailure(domExceptionShapedTimeout)).toBe('normal');
  });

  it('still escalates a real X auth/cookie expiry to dead via the normal path', () => {
    const authError = new Error(
      'X GraphQL Playwright runner is not configured: set NANOCLAW_X_STORAGE_STATE to an authenticated X storage-state JSON file',
    );
    expect(classifyFetchFailure(authError)).toBe('normal');

    let last = recordFetchFailure(db, sourceId, authError);
    for (let i = 1; i < DEAD_FAIL_THRESHOLD; i++) {
      last = recordFetchFailure(db, sourceId, authError);
    }
    expect(last).toMatchObject({ status: 'dead', consecutive_fails: DEAD_FAIL_THRESHOLD, becameDead: true });
  });
});

describe('terminal HTTP 404 auto-disables the source after confirmation (2026-06-12 forever-reprobe / 2026-07-13 false-removal)', () => {
  it.each([
    ['rss bare 404', 'HTTP 404'],
    ['youtube rss 404', 'YouTube RSS fetch failed with HTTP 404'],
  ])('classifies %s as terminal', (_label, message) => {
    expect(classifyFetchFailure(new Error(message))).toBe('terminal');
  });

  it('does not classify an id that merely contains 404 as terminal', () => {
    expect(classifyFetchFailure(new Error('fetch failed for item 12404'))).toBe('normal');
  });

  it('keeps a single transient 404 on the retry path (2026-06-16 YouTube false-removal regression)', () => {
    const result = recordFetchFailure(db, sourceId, new Error('YouTube RSS fetch failed with HTTP 404'));

    expect(result).toMatchObject({
      status: 'retry',
      consecutive_fails: 1,
      becameDead: false,
      becameDisabled: false,
    });

    const enabled = db.prepare('SELECT enabled FROM feed_sources WHERE id = ?').get(sourceId) as { enabled: number };
    expect(enabled.enabled).toBe(1);
  });

  it('disables the source and marks it dead once TERMINAL_CONFIRM_THRESHOLD consecutive 404s confirm the removal', () => {
    let result = recordFetchFailure(db, sourceId, new Error('YouTube RSS fetch failed with HTTP 404'));
    for (let i = 1; i < TERMINAL_CONFIRM_THRESHOLD; i++) {
      result = recordFetchFailure(db, sourceId, new Error('YouTube RSS fetch failed with HTTP 404'));
    }

    expect(result).toMatchObject({
      status: 'dead',
      consecutive_fails: TERMINAL_CONFIRM_THRESHOLD,
      becameDead: true,
      becameDisabled: true,
    });

    const enabled = db.prepare('SELECT enabled FROM feed_sources WHERE id = ?').get(sourceId) as { enabled: number };
    expect(enabled.enabled).toBe(0);

    expect(stateRow()).toMatchObject({
      last_fetch_status: 'dead',
      next_fetch_at: new Date(NOW.getTime() + DEAD_RETRY_INTERVAL_MS).toISOString(),
    });
  });

  it('does not refire becameDisabled when the source is already disabled', () => {
    for (let i = 0; i < TERMINAL_CONFIRM_THRESHOLD; i++) {
      recordFetchFailure(db, sourceId, new Error('HTTP 404'));
    }
    const after = recordFetchFailure(db, sourceId, new Error('HTTP 404'));
    expect(after.becameDisabled).toBe(false);
  });

  it('a success between 404s resets the confirmation streak', () => {
    recordFetchFailure(db, sourceId, new Error('HTTP 404'));
    recordFetchFailure(db, sourceId, new Error('HTTP 404'));
    recordFetchSuccess(db, sourceId, null);
    const afterRecovery = recordFetchFailure(db, sourceId, new Error('HTTP 404'));
    expect(afterRecovery).toMatchObject({ status: 'retry', consecutive_fails: 1, becameDisabled: false });
  });

  it('leaves a non-404 HTTP failure on the normal retry→dead escalation', () => {
    const first = recordFetchFailure(db, sourceId, new Error('HTTP 503'));
    expect(first).toMatchObject({ status: 'retry', becameDisabled: false });
    const enabled = db.prepare('SELECT enabled FROM feed_sources WHERE id = ?').get(sourceId) as { enabled: number };
    expect(enabled.enabled).toBe(1);
  });
});

describe('defaultMinIntervalSecondsForKind', () => {
  it('returns 3600 for podcast (1h cadence is generous for weekly YouTube channels)', () => {
    expect(defaultMinIntervalSecondsForKind('podcast')).toBe(3600);
  });

  it('returns 1800 for x_user (active accounts post several times per day)', () => {
    expect(defaultMinIntervalSecondsForKind('x_user')).toBe(1800);
  });

  it('returns 1800 for x_home', () => {
    expect(defaultMinIntervalSecondsForKind('x_home')).toBe(1800);
  });

  it('returns 1800 for x_list', () => {
    expect(defaultMinIntervalSecondsForKind('x_list')).toBe(1800);
  });

  it('returns 1800 for rss (matches the fe962d23 stated default for non-jintiankansha)', () => {
    expect(defaultMinIntervalSecondsForKind('rss')).toBe(1800);
  });
});
