import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-intelligence-bootstrap-test' };
});

import { closeDb, createAgentGroup, getDb } from '../../shared/db/index.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { inboundDbPath } from '../../core/session/session-manager.js';
import { bootstrapIntelligence } from './bootstrap.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-intelligence-bootstrap-test';

function now(): string {
  return new Date().toISOString();
}

function taskRows(
  sessionId: string,
): Array<{ id: string; series_id: string; status: string; recurrence: string | null }> {
  const db = new Database(inboundDbPath('system_intelligence', sessionId));
  try {
    return db
      .prepare(`SELECT id, series_id, status, recurrence FROM messages_in WHERE kind = 'task' ORDER BY id`)
      .all() as never;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  createAgentGroup({
    id: 'system_intelligence',
    name: 'Intelligence',
    folder: 'system_intelligence',
    created_at: now(),
  });
});

afterEach(() => {
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('bootstrapIntelligence', () => {
  it('creates one backend session with no messaging group or logical channel', () => {
    const result = bootstrapIntelligence(createHostCapabilities(), hostInstall.timezone);

    const session = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(result.sessionId) as {
      agent_group_id: string;
      messaging_group_id: string | null;
      thread_id: string | null;
      logical_channel_id: string | null;
    };
    expect(session.agent_group_id).toBe('system_intelligence');
    expect(session.messaging_group_id).toBeNull();
    expect(session.thread_id).toBeNull();
    expect(session.logical_channel_id).toBeNull();
  });

  it('is idempotent — a second run reuses the session and inserts nothing', () => {
    const first = bootstrapIntelligence(createHostCapabilities(), hostInstall.timezone);
    const second = bootstrapIntelligence(createHostCapabilities(), hostInstall.timezone);

    expect(second.sessionId).toBe(first.sessionId);
    expect(
      (
        getDb().prepare(`SELECT COUNT(*) AS n FROM sessions WHERE agent_group_id = 'system_intelligence'`).get() as {
          n: number;
        }
      ).n,
    ).toBe(1);
  });

  it('seeds no recurrence, so the retired nightly cannot respawn', () => {
    const result = bootstrapIntelligence(createHostCapabilities(), hostInstall.timezone);

    expect(result.insertedTaskIds).toEqual([]);
    expect(taskRows(result.sessionId)).toEqual([]);
  });

  it('leaves a pre-existing live nightly row untouched rather than reseeding it', () => {
    const result = bootstrapIntelligence(createHostCapabilities(), hostInstall.timezone);
    const db = new Database(inboundDbPath('system_intelligence', result.sessionId));
    db.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, status, tries, recurrence, series_id, content, process_after)
       VALUES ('intelligence-nightly', 900, datetime('now'), 'task', 'pending', 0, '0 2 * * *',
               'intelligence-nightly', '{"prompt":"legacy"}', datetime('now'))`,
    ).run();
    db.close();

    const second = bootstrapIntelligence(createHostCapabilities(), hostInstall.timezone);

    expect(second.insertedTaskIds).toEqual([]);
    expect(taskRows(result.sessionId)).toEqual([
      { id: 'intelligence-nightly', series_id: 'intelligence-nightly', status: 'pending', recurrence: '0 2 * * *' },
    ]);
  });
});
