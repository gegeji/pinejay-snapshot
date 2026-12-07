/**
 * Two-DB connection layer.
 *
 * The session uses two SQLite files to eliminate write contention across
 * the host-container mount boundary:
 *
 *   inbound.db  — host writes new messages here; container opens READ-ONLY
 *   outbound.db — container writes responses + acks here; host opens read-only
 *
 * Each file has exactly one writer, so no cross-process lock contention.
 *
 * ⚠ Cross-mount visibility: inbound.db MUST be journal_mode=DELETE (set by
 * the host when the file is created). WAL's `-shm` is memory-mapped and
 * VirtioFS does not propagate mmap coherency from host to guest, so a
 * WAL-mode inbound.db would leave this reader frozen on an early snapshot
 * and it would silently never see new host messages. See
 * src/core/session/session-manager.ts for the full set of cross-mount invariants and
 * scripts/sanity-live-poll.ts for the empirical validation.
 */
import { EFFECTS_TABLE_DDL } from '@shared/effects.js';
import { Database } from 'bun:sqlite';
import { registerRuntimeEventsDirResolver } from '../structured-events.js';
import { writeHeartbeatFile } from './heartbeat.js';

const DEFAULT_INBOUND_PATH = '/workspace/inbound.db';
const DEFAULT_OUTBOUND_PATH = '/workspace/outbound.db';
const DEFAULT_RUNTIME_EVENTS_DIR = '/workspace/runtime-events-pending';
const DEFAULT_HEARTBEAT_PATH = '/workspace/.heartbeat';
const DEFAULT_INCARNATION_ID = 'legacy-incarnation';
const STARTED_AT = process.env.NANOCLAW_CONTAINER_STARTED_AT || new Date().toISOString();

let _inbound: Database | null = null;
let _outbound: Database | null = null;
let _inboundIsTestMemory = false;
let _heartbeatPath: string = DEFAULT_HEARTBEAT_PATH;

registerRuntimeEventsDirResolver(() => runtimeEventsPendingPath());

function inboundPath(): string {
  return process.env.NANOCLAW_INBOUND_DB || DEFAULT_INBOUND_PATH;
}

function outboundPath(): string {
  return process.env.NANOCLAW_OUTBOUND_DB || DEFAULT_OUTBOUND_PATH;
}

export function runtimeEventsPendingPath(): string {
  return process.env.NANOCLAW_RUNTIME_EVENTS_DIR || DEFAULT_RUNTIME_EVENTS_DIR;
}

export function currentIncarnationId(): string {
  return process.env.NANOCLAW_CONTAINER_INCARNATION_ID || DEFAULT_INCARNATION_ID;
}

export function getTableColumns(db: Database, table: string): Set<string> {
  const cols = db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

function ensureProcessingAckIncarnationColumn(db: Database): void {
  const cols = getTableColumns(db, 'processing_ack');
  if (cols.size === 0 || cols.has('incarnation_id')) return;

  db.exec('ALTER TABLE processing_ack ADD COLUMN incarnation_id TEXT');
}

function ensureProcessingAckCrashColumns(db: Database): void {
  const cols = getTableColumns(db, 'processing_ack');
  if (cols.size === 0) return;
  if (!cols.has('crash_classification')) db.exec('ALTER TABLE processing_ack ADD COLUMN crash_classification TEXT');
  if (!cols.has('crash_message')) db.exec('ALTER TABLE processing_ack ADD COLUMN crash_message TEXT');
}

export function getInboundDb(): Database {
  if (!_inbound) {
    _inbound = new Database(inboundPath(), { readonly: true });
    _inboundIsTestMemory = false;
    _inbound.exec('PRAGMA busy_timeout = 5000');
  }
  return _inbound;
}

/**
 * Open a short-lived inbound reader for live host-owned state.
 *
 * The host is the only inbound writer, but on Apple Container/VirtioFS we saw
 * a live container keep reporting "0 pending" for minutes while a new
 * `sqlite3 /workspace/inbound.db` process in the same container immediately
 * saw the pending row. journal_mode=DELETE prevents WAL mmap staleness, but
 * it does not guarantee a long-lived Bun SQLite file handle observes host-side
 * writes promptly across the bind mount. Polling, routing, destination lookup,
 * edit/reaction targeting, interactive question responses, and task listing
 * all read host-owned tables whose freshness matters, so production readers
 * pay the open/query/close cost and treat inbound.db as an inbox snapshot.
 *
 * Tests that use initTestSessionDb() still get the in-memory handle so unit
 * helpers can insert rows directly.
 */
export function openInboundDbSnapshot(): { db: Database; close: () => void } {
  if (_inbound && _inboundIsTestMemory) {
    return { db: _inbound, close: () => {} };
  }
  const db = new Database(inboundPath(), { readonly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return { db, close: () => db.close() };
}

const inboundReadWait = new Int32Array(new SharedArrayBuffer(4));

export function withInboundDbSnapshot<T>(read: (db: Database) => T, onRetry?: () => void): T {
  const deadline = performance.now() + 5000;
  while (true) {
    try {
      const handle = openInboundDbSnapshot();
      try {
        return read(handle.db);
      } finally {
        handle.close();
      }
    } catch (error) {
      const remaining = deadline - performance.now();
      if ((error as { code?: unknown }).code !== 'SQLITE_READONLY_ROLLBACK' || remaining <= 0) throw error;
      Atomics.wait(inboundReadWait, 0, 0, Math.min(25, remaining));
      onRetry?.();
    }
  }
}

export const openInboundDbForPoll = openInboundDbSnapshot;

export function getOutboundDb(): Database {
  if (!_outbound) _outbound = openOutboundDb();
  return _outbound;
}

function openOutboundDb(): Database {
  const db = new Database(outboundPath());
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`
        CREATE TABLE IF NOT EXISTS session_state (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
    const cols = getTableColumns(db, 'session_state');
    if (!cols.has('updated_at')) {
      db.exec(`ALTER TABLE session_state ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`);
    }
    db.exec(`
        CREATE TABLE IF NOT EXISTS container_state (
          id                       INTEGER PRIMARY KEY CHECK (id = 1),
          current_tool             TEXT,
          tool_declared_timeout_ms INTEGER,
          tool_started_at          TEXT,
          updated_at               TEXT NOT NULL
        );
      `);
    ensureProcessingAckIncarnationColumn(db);
    ensureProcessingAckCrashColumns(db);
    db.exec(EFFECTS_TABLE_DDL);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

export function reopenOutboundDb(): Database {
  if (_outbound && _outbound.filename !== ':memory:') {
    try {
      _outbound.close();
    } catch {}
    _outbound = null;
  }
  return getOutboundDb();
}

function upsertContainerTool(tool: string | null, declaredTimeoutMs: number | null, startedAtIsNow: boolean): void {
  const now = new Date().toISOString();
  getOutboundDb()
    .prepare(
      `INSERT INTO container_state (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         current_tool = excluded.current_tool,
         tool_declared_timeout_ms = excluded.tool_declared_timeout_ms,
         tool_started_at = excluded.tool_started_at,
         updated_at = excluded.updated_at`,
    )
    .run(tool, declaredTimeoutMs, startedAtIsNow ? now : null, now);
}

export function setContainerToolInFlight(tool: string, declaredTimeoutMs: number | null): void {
  upsertContainerTool(tool, declaredTimeoutMs, true);
}

export function clearContainerToolInFlight(): void {
  upsertContainerTool(null, null, false);
}

const STALE_STREAK_THRESHOLD = 3;
let _heartbeatFailStreak = 0;
let _lastSuccessfulHeartbeatAt: string | null = null;
let _heartbeatStaleEventEmitted = false;

export function touchHeartbeat(): void {
  try {
    writeHeartbeatFile(_heartbeatPath, {
      incarnationId: currentIncarnationId(),
      startedAt: STARTED_AT,
    });
    _heartbeatFailStreak = 0;
    _heartbeatStaleEventEmitted = false;
    _lastSuccessfulHeartbeatAt = new Date().toISOString();
  } catch (err) {
    _heartbeatFailStreak++;
    if (_heartbeatFailStreak <= STALE_STREAK_THRESHOLD) {
      return;
    }
    if (_heartbeatStaleEventEmitted) return;
    _heartbeatStaleEventEmitted = true;
    void (async () => {
      try {
        const { writeStructuredError, errToString } = await import('../structured-events.js');
        const lastSeenAt = _lastSuccessfulHeartbeatAt ?? STARTED_AT;
        const staleForMs = Math.max(0, Date.now() - Date.parse(lastSeenAt));
        writeStructuredError({
          severity: 'warn',
          summary: `Heartbeat write failed ${_heartbeatFailStreak}× in a row`,
          detail: {
            kind: 'container.heartbeat-stale',
            lastSeenAt,
            staleForMs,
            thresholdMs: STALE_STREAK_THRESHOLD * 1000,
            incarnationId: currentIncarnationId(),
          },
        });
        // eslint-disable-next-line no-console
        console.error('[heartbeat] write failed', errToString(err));
      } catch {}
    })();
  }
}

export function _resetHeartbeatStreakForTests(): void {
  _heartbeatFailStreak = 0;
  _lastSuccessfulHeartbeatAt = null;
  _heartbeatStaleEventEmitted = false;
}

export function clearStaleProcessingAcks(): void {
  getOutboundDb().prepare("DELETE FROM processing_ack WHERE status IN ('processing', 'failed', 'crashed')").run();
}

export function initTestSessionDb(): { inbound: Database; outbound: Database } {
  _inbound = new Database(':memory:');
  _inboundIsTestMemory = true;
  _inbound.exec('PRAGMA foreign_keys = ON');
  _inbound.exec(`
    CREATE TABLE messages_in (
      id             TEXT PRIMARY KEY,
      seq            INTEGER UNIQUE,
      kind           TEXT NOT NULL,
      timestamp      TEXT NOT NULL,
      status         TEXT DEFAULT 'pending',
      process_after  TEXT,
      recurrence     TEXT,
      series_id      TEXT,
      tries          INTEGER DEFAULT 0,
      trigger        INTEGER NOT NULL DEFAULT 1,
      platform_id    TEXT,
      channel_type   TEXT,
      thread_id      TEXT,
      content        TEXT NOT NULL,
      turn_id        TEXT,
      system_prompt_addendum TEXT,
      on_wake        INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_messages_in_turn_id ON messages_in(turn_id);
    CREATE TABLE IF NOT EXISTS learning_turn_authority (
      inbound_message_id TEXT PRIMARY KEY,
      inbound_seq        INTEGER NOT NULL,
      actor_user_id      TEXT NOT NULL,
      updated_at         TEXT NOT NULL
    );
    CREATE TABLE delivered (
      message_out_id      TEXT PRIMARY KEY,
      platform_message_id TEXT,
      status              TEXT NOT NULL DEFAULT 'delivered',
      delivered_at        TEXT NOT NULL
    );
    CREATE TABLE destinations (
      name            TEXT PRIMARY KEY,
      display_name    TEXT,
      type            TEXT NOT NULL,
      channel_type    TEXT,
      platform_id     TEXT,
      agent_group_id  TEXT
    );
    CREATE TABLE session_routing (
      id           INTEGER PRIMARY KEY CHECK (id = 1),
      channel_type TEXT,
      platform_id  TEXT,
      thread_id    TEXT
    );
  `);

  _outbound = new Database(':memory:');
  _outbound.exec('PRAGMA foreign_keys = ON');
  _outbound.exec(`
    CREATE TABLE messages_out (
      id             TEXT PRIMARY KEY,
      seq            INTEGER UNIQUE,
      in_reply_to    TEXT,
      timestamp      TEXT NOT NULL,
      deliver_after  TEXT,
      recurrence     TEXT,
      kind           TEXT NOT NULL,
      platform_id    TEXT,
      channel_type   TEXT,
      thread_id      TEXT,
      content        TEXT NOT NULL
    );
    CREATE TABLE processing_ack (
      message_id     TEXT PRIMARY KEY,
      status         TEXT NOT NULL,
      status_changed TEXT NOT NULL,
      incarnation_id TEXT,
      crash_classification TEXT,
      crash_message TEXT
    );
    CREATE TABLE session_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE container_state (
      id                       INTEGER PRIMARY KEY CHECK (id = 1),
      current_tool             TEXT,
      tool_declared_timeout_ms INTEGER,
      tool_started_at          TEXT,
      updated_at               TEXT NOT NULL
    );
  `);
  _outbound.exec(EFFECTS_TABLE_DDL);

  return { inbound: _inbound, outbound: _outbound };
}

export function closeSessionDb(): void {
  _inbound?.close();
  _inbound = null;
  _inboundIsTestMemory = false;
  _outbound?.close();
  _outbound = null;
}
