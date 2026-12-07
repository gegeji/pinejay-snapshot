import type Database from 'better-sqlite3';

import type { SweepMaintenanceContribution } from '../../shared/contracts/sweep-maintenance.js';
import { log } from '../../shared/log.js';

import { getFeedDb } from './db.js';
import { notifyDeadSource } from './dead-alert.js';
import { countScorerEligiblePending, runFeedExpirySweep } from './expiry.js';
import { feedsHost } from './host-context.js';
import { tickFetchers } from './orchestrator.js';

const FEED_EXPIRY_INTERVAL_MS = 60 * 60 * 1000;
const FEED_SCORE_BACKLOG_WARN_COUNT = 200;
const FEED_SCORE_RENQUEUE_INTERVAL_MS = 60 * 60 * 1000;

const DAILY_ASSEMBLE_HOUR = 22;

let lastFeedExpirySweepAt = 0;
let lastFeedScoreReenqueueAt = 0;

export function _testOnly_resetFeedMaintenanceState(): void {
  lastFeedExpirySweepAt = 0;
  lastFeedScoreReenqueueAt = 0;
}

export interface FeedFetchOverrides {
  getDb?: () => Database.Database;
  tick?: typeof tickFetchers;
  onDeadTransition?: (sourceId: number) => void;
}

export async function runFeedFetchMaintenance(overrides: FeedFetchOverrides = {}): Promise<void> {
  const getDb = overrides.getDb ?? getFeedDb;
  const tick = overrides.tick ?? tickFetchers;
  const onDeadTransition = overrides.onDeadTransition ?? ((sourceId: number) => notifyDeadSource(getDb(), sourceId));
  await tick(getDb(), { onDeadTransition });
}

export function warnDailyAssembleBriefingGap(db: Database.Database, now: Date): boolean {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: feedsHost.get().install.timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(now)
        .map((part) => [part.type, part.value]),
    );
    const localDate = `${parts.year}-${parts.month}-${parts.day}`;
    const localHour = Number(parts.hour);
    if (localHour < DAILY_ASSEMBLE_HOUR) return false;
    const inUse = db.prepare('SELECT 1 AS found FROM feed_sources WHERE enabled = 1 LIMIT 1').get() as
      { found: number } | undefined;
    if (!inUse) return false;
    const row = db.prepare('SELECT 1 AS found FROM feed_briefings WHERE briefing_date = ? LIMIT 1').get(localDate) as
      { found: number } | undefined;
    if (row) return false;
    log.warn('daily_assemble produced no feed_briefings row for the elapsed window', {
      briefingDate: localDate,
      assembleHour: DAILY_ASSEMBLE_HOUR,
    });
    return true;
  } catch (err) {
    log.warn('daily_assemble briefing-gap probe failed', { err });
    return false;
  }
}

export interface FeedMaintenanceResult {
  ran: boolean;
  disabledSourceExpired: number;
  ageExpired: number;
  eligiblePending: number;
  reenqueuedScore: boolean;
  briefingGapWarned: boolean;
}

export function runFeedMaintenance(
  opts: {
    now?: Date;
    getDb?: () => Database.Database;
    expirySweep?: typeof runFeedExpirySweep;
    countEligible?: typeof countScorerEligiblePending;
    reenqueueScore?: () => void;
    warnBriefingGap?: (db: Database.Database, now: Date) => boolean;
  } = {},
): FeedMaintenanceResult {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const empty: FeedMaintenanceResult = {
    ran: false,
    disabledSourceExpired: 0,
    ageExpired: 0,
    eligiblePending: 0,
    reenqueuedScore: false,
    briefingGapWarned: false,
  };
  if (nowMs - lastFeedExpirySweepAt < FEED_EXPIRY_INTERVAL_MS) return empty;
  lastFeedExpirySweepAt = nowMs;

  const getDb = opts.getDb ?? getFeedDb;
  const expirySweep = opts.expirySweep ?? runFeedExpirySweep;
  const countEligible = opts.countEligible ?? countScorerEligiblePending;
  const reenqueueScore = opts.reenqueueScore;
  const warnBriefingGap = opts.warnBriefingGap ?? warnDailyAssembleBriefingGap;

  try {
    const db = getDb();

    const expired = expirySweep(db, { now });
    if (expired.disabledSourceExpired > 0 || expired.ageExpired > 0) {
      log.info('feed expiry sweep flipped pending → expired', {
        disabledSourceExpired: expired.disabledSourceExpired,
        ageExpired: expired.ageExpired,
      });
    }

    const eligiblePending = countEligible(db, { now });
    let reenqueuedScore = false;
    if (eligiblePending >= FEED_SCORE_BACKLOG_WARN_COUNT) {
      const canReenqueue = nowMs - lastFeedScoreReenqueueAt >= FEED_SCORE_RENQUEUE_INTERVAL_MS;
      log.warn('feed scoring backlog high — scorer throughput may be lagging', {
        eligiblePending,
        threshold: FEED_SCORE_BACKLOG_WARN_COUNT,
        reenqueue: canReenqueue,
      });
      if (canReenqueue) {
        lastFeedScoreReenqueueAt = nowMs;
        if (reenqueueScore) {
          try {
            reenqueueScore();
            reenqueuedScore = true;
          } catch (err) {
            log.warn('feed scoring re-enqueue failed', { err });
          }
        }
      }
    }

    const briefingGapWarned = warnBriefingGap(db, now);

    return {
      ran: true,
      disabledSourceExpired: expired.disabledSourceExpired,
      ageExpired: expired.ageExpired,
      eligiblePending,
      reenqueuedScore,
      briefingGapWarned,
    };
  } catch (err) {
    log.error('feed maintenance tick failed', { err });
    return { ...empty, ran: true };
  }
}

export const feedsSweepMaintenanceContribution: SweepMaintenanceContribution = {
  componentId: 'feeds',
  tasks: [
    {
      componentId: 'feeds',
      id: 'feed-fetchers',
      failureLabel: 'feed orchestrator tick failed',
      run: () => runFeedFetchMaintenance(),
    },
  ],
};
