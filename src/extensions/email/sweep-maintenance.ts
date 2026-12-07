import type Database from 'better-sqlite3';

import type { SweepMaintenanceContribution } from '../../shared/contracts/sweep-maintenance.js';
import {
  _testOnly_clearDigestWindowState,
  getEmailFetchStarts,
  isDigestWindowServed,
  isDigestWindowSuppressed,
  markDigestWindowServed,
  markDigestWindowSuppressed,
  recordEmailFetchCoverage,
} from '../feeds/digest-window-state.js';
import { getFeedDb } from '../feeds/db.js';
import { log } from '../../shared/log.js';

import { loadEmailConfig, type EmailConfig } from './config.js';
import { emailHost } from './host-context.js';
import { runEmailDigest } from './digest.js';
import { runEmailFetchTask, type EmailFetchTaskOptions } from './host-tasks.js';
import { selectPendingEmailStats } from './queries.js';

const EMAIL_FETCH_INTERVAL_MS = 30 * 60 * 1000;
const EMAIL_FETCH_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const EMAIL_DIGEST_HOURS = [9, 14, 19];
const EMAIL_DIGEST_JITTER_MINUTES = 60;
const EMAIL_BACKLOG_WARN_COUNT = 100;
const EMAIL_BACKLOG_WARN_AGE_MS = 72 * 60 * 60 * 1000;
export const EMAIL_TASK_WATCHDOG_MS = 5 * 60 * 1000;

let lastEmailFetchAt = 0;
let lastEmailDigestWindow: string | null = null;
let lastEmailSuppressedDigestWindow: string | null = null;

interface EmailDigestWindow {
  key: string;
  due: boolean;
}

export function _testOnly_resetEmailMaintenance(): void {
  _testOnly_resetEmailMaintenanceInMemoryOnly();
  _testOnly_clearDigestWindowState();
}

export function _testOnly_resetEmailMaintenanceInMemoryOnly(): void {
  lastEmailFetchAt = 0;
  lastEmailDigestWindow = null;
  lastEmailSuppressedDigestWindow = null;
}

export function runEmailMaintenance(
  opts: {
    now?: Date;
    getDb?: () => Database.Database;
    loadConfig?: () => EmailConfig;
    runFetchTask?: (
      db: Database.Database,
      opts: EmailFetchTaskOptions,
    ) => Promise<{ inserted: number; urgent: number; incompleteAccounts?: ReadonlySet<string> }>;
    runDigest?: typeof runEmailDigest;
    isDeliveryBound?: (logicalChannelId: string) => boolean;
    digestJitterMinute?: (windowKey: string) => number;
    timezone?: string;
  } = {},
): boolean {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const digestWindow = emailDigestWindow(
    now,
    opts.timezone ?? emailHost.get().timezone,
    opts.digestJitterMinute ?? defaultEmailDigestJitterMinute,
  );
  const fetchDue = nowMs - lastEmailFetchAt >= EMAIL_FETCH_INTERVAL_MS;
  const digestDue =
    digestWindow !== null &&
    digestWindow.due &&
    digestWindow.key !== lastEmailDigestWindow &&
    digestWindow.key !== lastEmailSuppressedDigestWindow &&
    !isDigestWindowServed(digestWindow.key) &&
    !isDigestWindowSuppressed(digestWindow.key);
  if (!fetchDue && !digestDue) return false;

  const getDb = opts.getDb ?? getFeedDb;
  const readConfig = opts.loadConfig ?? loadEmailConfig;
  const fetchTask = opts.runFetchTask ?? runEmailFetchTask;
  const digest = opts.runDigest ?? runEmailDigest;
  const isDeliveryBound = opts.isDeliveryBound ?? (() => true);

  const emailTaskBody = async (): Promise<void> => {
    const config = readConfig();
    if (config.accounts.length === 0 && !config.delivery) return;
    const db = getDb();
    const delivery = config.delivery && isDeliveryBound(config.delivery.logical_channel) ? config.delivery : null;
    if (fetchDue && config.accounts.length > 0) {
      const sinceByAccount = getEmailFetchStarts(
        config.accounts.map((account) => account.id),
        nowMs - EMAIL_FETCH_LOOKBACK_MS,
      );
      const { incompleteAccounts = new Set<string>() } = await fetchTask(db, {
        accounts: config.accounts,
        urgent: config.urgent,
        delivery,
        since: new Date(Math.min(...Array.from(sinceByAccount.values(), (start) => start.getTime()))),
        sinceByAccount,
      });
      recordEmailFetchCoverage(nowMs, sinceByAccount, incompleteAccounts);
      lastEmailFetchAt = nowMs;
    }
    if (digestDue && digestWindow && !delivery) {
      log.warn('email digest skipped because delivery channel is not bound', {
        logicalChannelId: config.delivery?.logical_channel ?? null,
        digestWindow: digestWindow.key,
      });
      lastEmailSuppressedDigestWindow = digestWindow.key;
      markDigestWindowSuppressed(digestWindow.key);
    }
    if (digestDue && digestWindow && delivery) {
      const result = await digest(db, { logicalChannelId: delivery.logical_channel, windowKey: digestWindow.key, now });
      lastEmailDigestWindow = digestWindow.key;
      markDigestWindowServed(digestWindow.key);
      logEmailDigestBacklog(db, now, digestWindow.key, result.queued);
    }
  };

  pendingWork = emailTaskBody;
  return true;
}

let pendingWork: (() => Promise<void>) | null = null;

export function takePendingEmailWork(): (() => Promise<void>) | null {
  const work = pendingWork;
  pendingWork = null;
  return work;
}

function logEmailDigestBacklog(db: Database.Database, now: Date, digestWindow: string, queued: number): void {
  try {
    const stats = selectPendingEmailStats(db);
    const oldestMs = stats.oldestReceivedAt ? Date.parse(stats.oldestReceivedAt) : NaN;
    const oldestAgeMs = Number.isNaN(oldestMs) ? 0 : now.getTime() - oldestMs;
    const meta = {
      digestWindow,
      queued,
      pendingTotal: stats.count,
      oldestReceivedAt: stats.oldestReceivedAt,
      oldestAgeHours: Math.round(oldestAgeMs / (60 * 60 * 1000)),
    };
    if (stats.count > EMAIL_BACKLOG_WARN_COUNT || oldestAgeMs > EMAIL_BACKLOG_WARN_AGE_MS) {
      log.warn('email digest backlog growing — summarizer may be stalled', meta);
    } else {
      log.info('email digest enqueued', meta);
    }
  } catch (err) {
    log.warn('email digest backlog probe failed', { err });
  }
}

function emailDigestWindow(
  now: Date,
  timezone: string,
  digestJitterMinute: (windowKey: string) => number,
): EmailDigestWindow | null {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  const hour = Number(parts.hour);
  if (!EMAIL_DIGEST_HOURS.includes(hour)) return null;
  const key = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}`;
  const minute = Number(parts.minute);
  const jitterMinute = normalizeEmailDigestJitterMinute(digestJitterMinute(key));
  return { key, due: minute >= jitterMinute };
}

function normalizeEmailDigestJitterMinute(minute: number): number {
  if (!Number.isFinite(minute)) return 0;
  return Math.max(0, Math.min(EMAIL_DIGEST_JITTER_MINUTES - 1, Math.floor(minute)));
}

function defaultEmailDigestJitterMinute(windowKey: string): number {
  let hash = 0x811c9dc5;
  for (const char of windowKey) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % EMAIL_DIGEST_JITTER_MINUTES;
}

export const emailSweepMaintenanceContribution: SweepMaintenanceContribution = {
  componentId: 'email',
  tasks: [
    {
      componentId: 'email',
      id: 'email-lane',
      watchdogMs: EMAIL_TASK_WATCHDOG_MS,
      failureLabel: 'email task tick failed',
      run: (ctx) => {
        runEmailMaintenance({ now: ctx.now });
      },
    },
  ],
};
