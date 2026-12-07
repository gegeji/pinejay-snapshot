import type Database from 'better-sqlite3';

import { nextDelayMs } from '../../shared/util/backoff.js';

const BACKOFF_BASE_MS = 6 * 60 * 1000;
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;
export const DEAD_FAIL_THRESHOLD = 5;
export const DEAD_RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const TERMINAL_CONFIRM_THRESHOLD = 3;

type FeedStateFailureRow = {
  consecutive_fails: number;
  last_fetch_status: 'ok' | 'retry' | 'dead' | null;
};

export interface RecordFetchFailureResult {
  status: 'retry' | 'dead';
  consecutive_fails: number;
  becameDead: boolean;
  becameDisabled: boolean;
}

type FetchFailureClass = 'soft' | 'terminal' | 'normal';

type DueStateRow = {
  last_fetch_status: 'ok' | 'retry' | 'dead';
  next_fetch_at: string | null;
  last_fetch_at: string | null;
  min_interval_seconds: number | null;
};

export type FeedSourceKind = 'x_home' | 'x_user' | 'x_list' | 'rss' | 'podcast' | 'external_json';

export const FEED_SOURCE_KINDS = [
  'podcast',
  'x_user',
  'x_home',
  'x_list',
  'rss',
  'external_json',
] as const satisfies ReadonlyArray<FeedSourceKind>;

export function defaultMinIntervalSecondsForKind(kind: FeedSourceKind): number {
  switch (kind) {
    case 'podcast':
      return 3600;
    case 'external_json':
      return 21600;
    case 'x_user':
    case 'x_home':
    case 'x_list':
    case 'rss':
      return 1800;
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unhandled FeedSourceKind: ${_exhaustive as string}`);
    }
  }
}

export function recordFetchSuccess(db: Database.Database, source_id: number, cursor: string | null): void {
  const now = new Date().toISOString();

  db.prepare(
    `
      INSERT INTO feed_state (
        source_id,
        last_cursor,
        last_fetch_at,
        last_fetch_status,
        last_fetch_error,
        consecutive_fails,
        next_fetch_at
      )
      VALUES (?, ?, ?, 'ok', NULL, 0, NULL)
      ON CONFLICT(source_id) DO UPDATE SET
        last_cursor = excluded.last_cursor,
        last_fetch_at = excluded.last_fetch_at,
        last_fetch_status = 'ok',
        last_fetch_error = NULL,
        consecutive_fails = 0,
        next_fetch_at = NULL
    `,
  ).run(source_id, cursor, now);
}

export function recordFetchFailure(db: Database.Database, source_id: number, error: unknown): RecordFetchFailureResult {
  let result: RecordFetchFailureResult = {
    status: 'retry',
    consecutive_fails: 0,
    becameDead: false,
    becameDisabled: false,
  };

  const failureClass = classifyFetchFailure(error);

  const run = db.transaction(() => {
    const existing = db
      .prepare('SELECT consecutive_fails, last_fetch_status FROM feed_state WHERE source_id = ?')
      .get(source_id) as FeedStateFailureRow | undefined;
    const fails = (existing?.consecutive_fails ?? 0) + 1;

    const reachedDeadThreshold = fails >= DEAD_FAIL_THRESHOLD && failureClass !== 'soft';

    const terminalConfirmed = failureClass === 'terminal' && fails >= TERMINAL_CONFIRM_THRESHOLD;
    const status: 'retry' | 'dead' = terminalConfirmed || reachedDeadThreshold ? 'dead' : 'retry';
    const becameDead = status === 'dead' && existing?.last_fetch_status !== 'dead';
    const now = new Date().toISOString();
    const delayMs = status === 'dead' ? DEAD_RETRY_INTERVAL_MS : backoffDelayMs(fails);
    const nextFetchAt = new Date(Date.now() + delayMs).toISOString();
    const fetchError = formatFetchError(error);

    db.prepare(
      `
        INSERT INTO feed_state (
          source_id,
          last_fetch_at,
          last_fetch_status,
          last_fetch_error,
          consecutive_fails,
          next_fetch_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET
          last_fetch_at = excluded.last_fetch_at,
          last_fetch_status = excluded.last_fetch_status,
          last_fetch_error = excluded.last_fetch_error,
          consecutive_fails = excluded.consecutive_fails,
          next_fetch_at = excluded.next_fetch_at
      `,
    ).run(source_id, now, status, fetchError, fails, nextFetchAt);

    let becameDisabled = false;
    if (terminalConfirmed) {
      const info = db.prepare('UPDATE feed_sources SET enabled = 0 WHERE id = ? AND enabled = 1').run(source_id);
      becameDisabled = info.changes > 0;
    }

    result = { status, consecutive_fails: fails, becameDead, becameDisabled };
  });

  run();
  return result;
}

export function classifyFetchFailure(error: unknown): FetchFailureClass {
  const message = fetchErrorMessage(error);

  if (isTerminalHttpRemoval(message)) return 'terminal';
  if (isTransientPlaywrightError(message)) return 'soft';
  return 'normal';
}

function fetchErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isTerminalHttpRemoval(message: string): boolean {
  return /\bHTTP 404\b/.test(message) || /\b404 Not Found\b/i.test(message);
}

function isTransientPlaywrightError(message: string): boolean {
  if (/storage state|user data dir|not configured|login|log in|sign in|unauthorized|auth/i.test(message)) {
    return false;
  }

  // The transient browser-flake set. TargetClosedError and TimeoutError are
  // Playwright error class names, but `name` alone is not Playwright-specific:
  // Node's undici `fetch()` rejects an `AbortSignal.timeout()` abort with a
  // DOMException whose `.name` is also exactly 'TimeoutError' (message "The
  // operation was aborted due to timeout"). rss-fetcher/follow-builders-fetcher
  // use that same AbortSignal.timeout for their HTTP layer, so a name-only
  // check here would misclassify a hung upstream as a harmless browser flake,
  // permanently pinning the source to 'retry' and suppressing both the dead
  // alert (orchestrator.ts) and the health-report dead-source listing
  // (queries.ts). Require the message to carry Playwright's own wording too —
  // the "timeline … not observed / not usable" strings are x-fetcher's own
  // retryable signals when the page reached domcontentloaded before the React
  // app issued its GraphQL timeline call. Treating these as soft is the core
  // of the false-dead-alert fix; treating a DOMException fetch-timeout as
  // soft is not.
  return (
    /TargetClosedError|Target (?:page|browser|closed)|Target closed/i.test(message) ||
    /Timeout .*exceeded|TimeoutError/i.test(message) ||
    /timeline response was not observed/i.test(message) ||
    /timeline responses were not usable/i.test(message)
  );
}

export function isDueForFetch(db: Database.Database, source_id: number): boolean {
  const row = db
    .prepare(
      `
        SELECT
          st.last_fetch_status,
          st.next_fetch_at,
          st.last_fetch_at,
          src.min_interval_seconds
        FROM feed_state st
        JOIN feed_sources src ON src.id = st.source_id
        WHERE st.source_id = ?
      `,
    )
    .get(source_id) as DueStateRow | undefined;

  if (!row) return true;
  if (row.next_fetch_at && new Date(row.next_fetch_at).getTime() > Date.now()) {
    return false;
  }

  if (row.last_fetch_status === 'ok' && row.min_interval_seconds !== null && row.last_fetch_at !== null) {
    const earliest = new Date(row.last_fetch_at).getTime() + row.min_interval_seconds * 1000;
    if (Date.now() < earliest) return false;
  }

  return true;
}

function backoffDelayMs(fails: number): number {
  return nextDelayMs(fails + 1, { baseMs: BACKOFF_BASE_MS, capMs: MAX_BACKOFF_MS, jitterRatio: 0 });
}

function formatFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    return code ? `${error.message}: ${code} ${cause.message}` : `${error.message}: ${cause.message}`;
  }
  if (typeof cause === 'string' && cause.length > 0) {
    return `${error.message}: ${cause}`;
  }
  return error.message;
}
