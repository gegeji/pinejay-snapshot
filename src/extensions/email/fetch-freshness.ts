import fs from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';

import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { getLastSuccessfulFetchAtMs } from '../feeds/digest-window-state.js';
import { getFeedDb } from '../feeds/db.js';
import { log } from '../../shared/log.js';

import { inspectEmailConfig, type EmailConfigInspection } from './config.js';
import { emailHost } from './host-context.js';

export const EMAIL_FETCH_STALE_HOURS = 6;
const HOUR_MS = 3_600_000;
const CHECK_INTERVAL_MS = 30 * 60_000;
const STATE_FILE = 'email-fetch-alert.json';

export type EmailFetchStaleReason = 'config-missing' | 'no-successful-fetch';

export type EmailFetchHealth =
  | { status: 'unused' }
  | { status: 'disabled' }
  | { status: 'fresh'; lastSuccessfulFetchAt: string | null }
  | {
      status: 'stale';
      reason: EmailFetchStaleReason;
      lastSuccessfulFetchAt: string | null;
      staleHours: number | null;
      configPath: string;
      accounts: string;
      error: string;
      summary: string;
    };

interface AlertState {
  stale?: { reason: EmailFetchStaleReason; alertedDay: string };
  noFetchSinceMs?: number;
}

export interface EmailFetchFreshnessDeps {
  now?: () => Date;
  timezone?: string;
  inspectConfig?: () => EmailConfigInspection;
  hasFetchedEmail?: () => boolean;
  lastSuccessfulFetchAtMs?: () => number | null;
  statePath?: string;
  recordEvent?: (input: RecordRuntimeEventInput) => void;
}

export function feedDbHasFetchedEmail(db: Database.Database = getFeedDb()): boolean {
  try {
    return db.prepare('SELECT 1 FROM email_items LIMIT 1').get() !== undefined;
  } catch (err) {
    if (err instanceof Error && /no such table/i.test(err.message)) return false;
    throw err;
  }
}

function readState(file: string): AlertState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as AlertState;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return {};
}

function writeState(file: string, state: AlertState): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state)}\n`);
  } catch (err) {
    log.warn('email fetch alert state write failed', { err });
  }
}

function localDay(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function hoursBetween(fromMs: number, toMs: number): number {
  return Math.round(((toMs - fromMs) / HOUR_MS) * 10) / 10;
}

function assess(
  nowMs: number,
  inspection: EmailConfigInspection,
  lastFetchMs: number | null,
  state: AlertState,
): EmailFetchHealth {
  const lastSuccessfulFetchAt = lastFetchMs === null ? null : new Date(lastFetchMs).toISOString();
  const staleHours = lastFetchMs === null ? null : hoursBetween(lastFetchMs, nowMs);
  const since = staleHours === null ? '' : `；上次成功抓取在 ${Math.floor(staleHours)} 小时前`;
  if (inspection.status !== 'loaded') {
    return {
      status: 'stale',
      reason: 'config-missing',
      lastSuccessfulFetchAt,
      staleHours,
      configPath: inspection.configPath,
      accounts: '',
      error: inspection.error,
      summary:
        inspection.status === 'missing'
          ? `邮件配置文件缺失，邮件抓取已停止${since}`
          : `邮件配置文件无法读取，邮件抓取已停止${since}`,
    };
  }
  const accounts = inspection.config.accounts.map((account) => account.id).join(',');
  if (!accounts) return { status: 'disabled' };
  const sinceMs = lastFetchMs ?? state.noFetchSinceMs ?? nowMs;
  if (nowMs - sinceMs <= EMAIL_FETCH_STALE_HOURS * HOUR_MS) return { status: 'fresh', lastSuccessfulFetchAt };
  return {
    status: 'stale',
    reason: 'no-successful-fetch',
    lastSuccessfulFetchAt,
    staleHours,
    configPath: inspection.configPath,
    accounts,
    error: '',
    summary:
      staleHours === null
        ? `邮件已启用，但超过 ${EMAIL_FETCH_STALE_HOURS} 小时没有成功抓取过`
        : `邮件已 ${Math.floor(staleHours)} 小时没有成功抓取`,
  };
}

export function checkEmailFetchFreshness(deps: EmailFetchFreshnessDeps = {}): EmailFetchHealth {
  if (!(deps.hasFetchedEmail ?? feedDbHasFetchedEmail)()) return { status: 'unused' };
  const now = (deps.now ?? (() => new Date()))();
  const nowMs = now.getTime();
  const file = deps.statePath ?? path.join(emailHost.get().dataDir, STATE_FILE);
  const record = deps.recordEvent ?? recordRuntimeEvent;
  const inspection = (deps.inspectConfig ?? inspectEmailConfig)();
  const lastFetchMs = (deps.lastSuccessfulFetchAtMs ?? getLastSuccessfulFetchAtMs)();

  const state = readState(file);
  const before = JSON.stringify(state);
  const fetchExpected = inspection.status === 'loaded' && inspection.config.accounts.length > 0;
  if (fetchExpected && lastFetchMs === null) state.noFetchSinceMs ??= nowMs;
  else delete state.noFetchSinceMs;

  const health = assess(nowMs, inspection, lastFetchMs, state);
  const previous = state.stale;
  if (health.status === 'stale') {
    const today = localDay(now, deps.timezone ?? emailHost.get().timezone);
    const due =
      !previous ||
      previous.alertedDay !== today ||
      (health.reason === 'config-missing' && previous.reason !== 'config-missing');
    if (due) {
      record({
        severity: 'warn',
        summary: health.summary,
        detail: {
          kind: 'email.fetch-stale',
          reason: health.reason,
          lastSuccessfulFetchAt: health.lastSuccessfulFetchAt,
          staleHours: health.staleHours,
          configPath: health.configPath,
          accounts: health.accounts,
          error: health.error,
        },
      });
      state.stale = { reason: health.reason, alertedDay: today };
    } else {
      state.stale = { reason: health.reason, alertedDay: previous.alertedDay };
    }
  } else if (previous) {
    record({
      severity: 'warn',
      summary: health.status === 'disabled' ? '邮件配置已改为不抓取，停抓告警解除' : '邮件抓取已恢复',
      detail: {
        kind: 'email.fetch-recovered',
        reason: previous.reason,
        lastSuccessfulFetchAt: lastFetchMs === null ? null : new Date(lastFetchMs).toISOString(),
        staleHours: lastFetchMs === null ? null : hoursBetween(lastFetchMs, nowMs),
        configPath: inspection.configPath,
        accounts: inspection.status === 'loaded' ? inspection.config.accounts.map((a) => a.id).join(',') : '',
      },
    });
    delete state.stale;
  }
  if (JSON.stringify(state) !== before) writeState(file, state);
  return health;
}

let lastCheckAtMs: number | null = null;

export function runEmailFetchFreshnessJob(
  ctx: { now: Date; rehearsal?: boolean },
  check: (deps: EmailFetchFreshnessDeps) => unknown = checkEmailFetchFreshness,
): void {
  if (ctx.rehearsal) return;
  const nowMs = ctx.now.getTime();
  if (lastCheckAtMs !== null && nowMs - lastCheckAtMs < CHECK_INTERVAL_MS) return;
  lastCheckAtMs = nowMs;
  check({ now: () => ctx.now });
}

export function _testOnly_resetEmailFetchFreshnessJob(): void {
  lastCheckAtMs = null;
}
