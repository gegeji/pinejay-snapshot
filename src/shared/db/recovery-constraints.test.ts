import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config.js', async () => {
  const actual = await vi.importActual('../config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-recovery-constraints-test-${process.pid}` };
});

import { closeDb } from './index.js';
import { getDb } from './connection.js';
import { createAgentGroup } from './agent-groups.js';
import { ensureSchema, LIVE_TASK_SERIES_INDEX, migrateRecoveryConstraints, openInboundDbRaw } from './session-db.js';
import { insertTask } from '../../core/scheduling/db.js';
import { inboundDbPath, openInboundDb } from '../../core/session/session-manager.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

const TEST_DIR = `/tmp/nanoclaw-recovery-constraints-test-${process.pid}`;
const GROUP = 'constraint_group';

function task(id: string) {
  return {
    id,
    processAfter: '2026-10-30T09:00:00.000Z',
    recurrence: '0 9 * * *',
    platformId: null,
    channelType: null,
    threadId: null,
    content: '{}',
  };
}

function freshInbound(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ensureSchema(file, 'inbound');
  return openInboundDbRaw(file);
}

function hasIndex(db: ReturnType<typeof openInboundDbRaw>): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(LIVE_TASK_SERIES_INDEX),
  );
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('recovery unique keys on a session inbound database', () => {
  it('creates the live-series index and absorbs a repeated task id or a second live occurrence', () => {
    const db = freshInbound(path.join(TEST_DIR, 'fresh', 'inbound.db'));
    expect(migrateRecoveryConstraints(db)).toBeNull();
    expect(hasIndex(db)).toBe(true);

    expect(insertTask(db, task('t-1'))).toBe(true);
    expect(insertTask(db, task('t-1'))).toBe(false);
    const second = db
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id)
         VALUES ('t-1@later', 100, 'task', '2026-10-30T00:00:00Z', 'pending', '{}', 't-1') ON CONFLICT DO NOTHING`,
      )
      .run();
    expect(second.changes).toBe(0);
    db.prepare("UPDATE messages_in SET status = 'paused' WHERE id = 't-1'").run();
    db.prepare("UPDATE messages_in SET status = 'pending' WHERE id = 't-1'").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM messages_in WHERE series_id = 't-1'").get()).toEqual({ n: 1 });
    db.close();
  });

  it('reports rows that already break the key instead of failing, and builds the index once they are settled', () => {
    const db = freshInbound(path.join(TEST_DIR, 'dup', 'inbound.db'));
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id) VALUES
         ('s-a', 2, 'task', '2026-10-30T00:00:00Z', 'pending', '{}', 'series-x'),
         ('s-b', 4, 'task', '2026-10-30T00:00:00Z', 'pending', '{}', 'series-x')`,
    ).run();
    expect(migrateRecoveryConstraints(db)).toEqual({
      index: LIVE_TASK_SERIES_INDEX,
      keys: ['series-x'],
      duplicateKeyCount: 1,
    });
    expect(hasIndex(db)).toBe(false);
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = 's-a'").run();
    expect(migrateRecoveryConstraints(db)).toBeNull();
    expect(hasIndex(db)).toBe(true);
    db.close();
  });

  it('opens a session with duplicates normally and records one storage.duplicate-keys event', () => {
    createAgentGroup({
      id: GROUP,
      name: 'constraints',
      folder: GROUP,
      created_at: '2026-10-30T00:00:00Z',
    });
    const sessionId = 'sess-dup';
    const raw = freshInbound(inboundDbPath(GROUP, sessionId));
    raw
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, series_id) VALUES
           ('d-a', 2, 'task', '2026-10-30T00:00:00Z', 'pending', '{}', 'series-d'),
           ('d-b', 4, 'task', '2026-10-30T00:00:00Z', 'paused', '{}', 'series-d')`,
      )
      .run();
    raw.close();

    for (let i = 0; i < 3; i++) openInboundDb(GROUP, sessionId).close();

    const events = getDb()
      .prepare("SELECT session_id, detail_json FROM runtime_events WHERE kind = 'storage.duplicate-keys'")
      .all() as Array<{ session_id: string; detail_json: string }>;
    expect(events).toHaveLength(1);
    expect(events[0].session_id).toBe(sessionId);
    expect(JSON.parse(events[0].detail_json)).toMatchObject({ keys: ['series-d'], duplicateKeyCount: 1 });
  });
});
