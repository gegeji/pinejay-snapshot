import fs from 'node:fs';
import path from 'node:path';

import { feedsHost } from './host-context.js';
import { log } from '../../shared/log.js';

const STATE_FILE = 'email-digest-state.json';

interface DigestWindowState {
  servedWindows?: string[];
  suppressedWindows?: string[];
  lastSuccessfulFetchAtMs?: number;
  emailFetchBackfillFromMs?: number;
  fetchCoverageByAccount?: Record<string, number>;
}

const MAX_TRACKED_WINDOWS = 16;

function stateFilePath(): string {
  return path.join(feedsHost.get().install.dataDir, STATE_FILE);
}

function readState(): DigestWindowState {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFilePath(), 'utf8')) as DigestWindowState;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return {};
}

function writeState(state: DigestWindowState): void {
  try {
    fs.mkdirSync(feedsHost.get().install.dataDir, { recursive: true });
    fs.writeFileSync(stateFilePath(), `${JSON.stringify(state)}\n`);
  } catch (err) {
    log.warn('email digest window state write failed', { err });
  }
}

function pushBounded(list: string[] | undefined, key: string): string[] {
  const next = (list ?? []).filter((k) => k !== key);
  next.push(key);
  return next.length > MAX_TRACKED_WINDOWS ? next.slice(next.length - MAX_TRACKED_WINDOWS) : next;
}

export function isDigestWindowServed(windowKey: string): boolean {
  return (readState().servedWindows ?? []).includes(windowKey);
}

export function isDigestWindowSuppressed(windowKey: string): boolean {
  return (readState().suppressedWindows ?? []).includes(windowKey);
}

export function markDigestWindowServed(windowKey: string): void {
  const state = readState();
  state.servedWindows = pushBounded(state.servedWindows, windowKey);
  writeState(state);
}

export function markDigestWindowSuppressed(windowKey: string): void {
  const state = readState();
  state.suppressedWindows = pushBounded(state.suppressedWindows, windowKey);
  writeState(state);
}

export function getLastSuccessfulFetchAtMs(): number | null {
  const value = readState().lastSuccessfulFetchAtMs;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function getEmailFetchStarts(accounts: string[], defaultStartMs: number): Map<string, Date> {
  const state = readState();
  const legacyStarts = [
    state.lastSuccessfulFetchAtMs,
    state.fetchCoverageByAccount ? undefined : state.emailFetchBackfillFromMs,
  ].filter((start): start is number => typeof start === 'number' && Number.isFinite(start));
  const fallback = Math.min(defaultStartMs, ...legacyStarts);
  return new Map(
    accounts.map((account) => {
      const covered = state.fetchCoverageByAccount?.[account];
      const start =
        typeof covered === 'number' && Number.isFinite(covered) ? Math.min(defaultStartMs, covered) : fallback;
      return [account, new Date(start)];
    }),
  );
}

export function recordEmailFetchCoverage(
  nowMs: number,
  starts: ReadonlyMap<string, Date>,
  incomplete: ReadonlySet<string>,
): void {
  const state = readState();
  const deferred: number[] = [];
  state.fetchCoverageByAccount = Object.fromEntries(
    Array.from(starts, ([account, since]) => {
      if (!incomplete.has(account)) return [account, nowMs];
      const start = since.getTime();
      deferred.push(start);
      return [account, start];
    }),
  );
  state.lastSuccessfulFetchAtMs = nowMs;
  if (deferred.length) state.emailFetchBackfillFromMs = Math.min(...deferred);
  else delete state.emailFetchBackfillFromMs;
  writeState(state);
}

export function _testOnly_clearDigestWindowState(): void {
  try {
    fs.rmSync(stateFilePath(), { force: true });
  } catch {}
}
