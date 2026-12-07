import type Database from 'better-sqlite3';

import { isDueForFetch, type FeedSourceKind } from './backoff.js';
import { fetchFollowBuildersSource } from './follow-builders-fetcher.js';
import { fetchJinaProfile } from './jina-profile.js';
import { fetchPodcastSource } from './podcast-fetcher.js';
import { fetchRssSource } from './rss-fetcher.js';
import { fetchXSource } from './x-fetcher.js';
import { capabilityUnavailableMessage } from '../../shared/contracts/shared/capabilities.js';
import { isCapabilityAvailable, recordCapabilityUnavailable } from '../../shared/capabilities.js';
import { log } from '../../shared/log.js';
import { isNetworkAvailable } from '../../shared/util/backoff.js';

type FeedSourceRow = {
  id: number;
  kind: FeedSourceKind;
};

type FetchStateRow = {
  last_fetch_status: 'ok' | 'retry' | 'dead';
};

export type TickOptions = {
  manualRetry?: {
    sourceId: number;
    onStart: () => Promise<void>;
    onFinish?: (result: 'ok' | 'failed') => Promise<void>;
  };
  x?: typeof fetchXSource;
  jina?: typeof fetchJinaProfile;
  rss?: typeof fetchRssSource;
  podcast?: typeof fetchPodcastSource;
  externalJson?: typeof fetchFollowBuildersSource;
  now?: Date;
  awakeHours?: { start: number; end: number };
  onDeadTransition?: (sourceId: number) => void;
  networkProbe?: () => Promise<boolean>;
};

const DEFAULT_AWAKE_HOURS = { start: 8, end: 23 };
const activeSources = new WeakMap<Database.Database, Set<number>>();

export type ManualRetryResult =
  'ok' | 'failed' | 'busy' | 'unavailable' | 'disabled' | 'offline' | 'capability-unavailable';

export async function tickFetchers(db: Database.Database, opts: TickOptions = {}): Promise<ManualRetryResult | void> {
  const networkProbe = opts.networkProbe ?? isNetworkAvailable;
  if (!(await networkProbe())) {
    log.info('feeds: skipping tick — host network offline');
    return opts.manualRetry ? 'offline' : undefined;
  }
  const x = opts.x ?? fetchXSource;
  const rss = opts.rss ?? fetchRssSource;
  const podcast = opts.podcast ?? fetchPodcastSource;
  const externalJson = opts.externalJson ?? fetchFollowBuildersSource;
  const now = opts.now ?? new Date();
  const awakeHours = opts.awakeHours ?? DEFAULT_AWAKE_HOURS;
  const isAwake = isWithinAwakeHours(now.getHours(), awakeHours);
  const sources = db
    .prepare(
      `
        SELECT id, kind
        FROM feed_sources
        WHERE enabled = 1
        ORDER BY id ASC
      `,
    )
    .all() as FeedSourceRow[];

  for (const source of sources) {
    if (opts.manualRetry && source.id !== opts.manualRetry.sourceId) continue;
    if (isXSourceKind(source.kind) && !isCapabilityAvailable('x_scrape')) {
      if (opts.manualRetry) {
        recordCapabilityUnavailable('x_scrape', {
          entryPoint: 'feeds.manual-retry',
          operation: `retry feed source ${source.id} (${source.kind})`,
        });
        return 'capability-unavailable';
      }
      reportXSourcesSkippedOnce(source);
      continue;
    }
    const active = activeSources.get(db) ?? new Set<number>();
    activeSources.set(db, active);
    if (active.has(source.id)) {
      if (opts.manualRetry) return 'busy';
      continue;
    }
    if (opts.manualRetry) {
      const state = db.prepare('SELECT last_fetch_status FROM feed_state WHERE source_id = ?').get(source.id) as
        { last_fetch_status: string } | undefined;
      if (state?.last_fetch_status === 'ok') return 'ok';
      if (!state || !['retry', 'dead'].includes(state.last_fetch_status)) return 'unavailable';
    } else {
      if (!isDueForFetch(db, source.id)) continue;
      if (!isAwake && isAwakeHourBoundKind(source.kind)) continue;
    }

    const preState = opts.onDeadTransition
      ? (db.prepare('SELECT last_fetch_status FROM feed_state WHERE source_id = ?').get(source.id) as
          FetchStateRow | undefined)
      : undefined;

    let attemptResult: 'ok' | 'failed' = 'failed';
    try {
      active.add(source.id);
      if (opts.manualRetry) await opts.manualRetry.onStart();
      if (isXSourceKind(source.kind)) {
        await x(db, source.id);
      } else if (source.kind === 'rss') {
        await rss(db, source.id);
      } else if (source.kind === 'external_json') {
        await externalJson(db, source.id);
      } else {
        await podcast(db, source.id);
      }
      attemptResult = 'ok';
      if (opts.manualRetry) return attemptResult;
    } catch (err) {
      log.warn('feed fetcher failed', { source_id: source.id, kind: source.kind, err });

      if (opts.onDeadTransition) {
        const post = db.prepare('SELECT last_fetch_status FROM feed_state WHERE source_id = ?').get(source.id) as
          FetchStateRow | undefined;
        const becameDead = post?.last_fetch_status === 'dead' && preState?.last_fetch_status !== 'dead';
        if (becameDead) {
          try {
            opts.onDeadTransition(source.id);
          } catch (alertErr) {
            log.warn('Dead-source alert hook threw', { source_id: source.id, err: alertErr });
          }
        }
      }
      if (opts.manualRetry) return 'failed';
    } finally {
      try {
        await opts.manualRetry?.onFinish?.(attemptResult);
      } finally {
        active.delete(source.id);
      }
    }
  }

  if (opts.manualRetry) return 'disabled';

  void opts.jina;
}

function isXSourceKind(kind: FeedSourceKind): boolean {
  return kind === 'x_home' || kind === 'x_user' || kind === 'x_list';
}

let xSkipReported = false;

function reportXSourcesSkippedOnce(source: FeedSourceRow): void {
  if (xSkipReported) return;
  xSkipReported = true;
  log.info('feeds: skipping X sources', { reason: capabilityUnavailableMessage('x_scrape') });
  recordCapabilityUnavailable('x_scrape', {
    entryPoint: 'feeds.tick',
    operation: `scheduled fetch of feed source ${source.id} (${source.kind}); further X sources skipped silently`,
  });
}

export function resetXSkipReportForTest(): void {
  xSkipReported = false;
}

function isAwakeHourBoundKind(kind: FeedSourceKind): boolean {
  return kind === 'x_home' || kind === 'x_user' || kind === 'x_list' || kind === 'rss' || kind === 'external_json';
}

function isWithinAwakeHours(hour: number, awakeHours: { start: number; end: number }): boolean {
  if (awakeHours.start === awakeHours.end) return true;
  if (awakeHours.start < awakeHours.end) {
    return hour >= awakeHours.start && hour < awakeHours.end;
  }
  return hour >= awakeHours.start || hour < awakeHours.end;
}
