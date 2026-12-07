import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-hermes-bootstrap-test' };
});

import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { inboundDbPath } from '../../core/session/session-manager.js';
import { bootstrapHermes } from './bootstrap.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-hermes-bootstrap-test';

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  createAgentGroup({
    id: 'hermes_agent',
    name: 'Hermes Agent',
    folder: 'hermes_agent',
    created_at: new Date().toISOString(),
  });
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('bootstrapHermes', () => {
  it('inserts the daily self-understanding recurrence row', () => {
    const result = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    expect(result.insertedTaskIds).toEqual(['hermes-weekly-self-understanding']);

    const db = new Database(inboundDbPath('hermes_agent', result.sessionId));
    const row = db
      .prepare(
        'SELECT id, kind, status, process_after, recurrence, series_id, channel_type, platform_id, thread_id, content FROM messages_in WHERE id = ?',
      )
      .get('hermes-weekly-self-understanding') as {
      id: string;
      kind: string;
      status: string;
      process_after: string;
      recurrence: string;
      series_id: string;
      channel_type: string | null;
      platform_id: string | null;
      thread_id: string | null;
      content: string;
    };
    db.close();

    expect(row.kind).toBe('task');
    expect(row.status).toBe('pending');
    expect(row.series_id).toBe('hermes-weekly-self-understanding');
    expect(row.process_after).toBeTruthy();
    expect(new Date(row.process_after).toString()).not.toBe('Invalid Date');
    expect(row.recurrence).toBe('0 10 * * *');
    expect(row.channel_type).toBeNull();
    expect(row.platform_id).toBeNull();
    expect(row.thread_id).toBeNull();
    expect(JSON.parse(row.content).prompt).toContain('Hermes prewake hook');
  });

  it('is idempotent and reuses the backend session', () => {
    const first = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    const second = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.insertedTaskIds).toEqual([]);
  });

  it('does not reseed after the seed id is dormant', () => {
    const first = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    const db = new Database(inboundDbPath('hermes_agent', first.sessionId));
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run('hermes-weekly-self-understanding');
    db.close();

    const second = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.insertedTaskIds).toEqual([]);

    const verifyDb = new Database(inboundDbPath('hermes_agent', first.sessionId));
    const row = verifyDb
      .prepare('SELECT COUNT(*) AS count FROM messages_in WHERE id = ?')
      .get('hermes-weekly-self-understanding') as { count: number };
    verifyDb.close();
    expect(row.count).toBe(1);
  });

  it('does not reseed when a live follow-up row exists for the series', () => {
    const first = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    const db = new Database(inboundDbPath('hermes_agent', first.sessionId));
    db.prepare("UPDATE messages_in SET status = 'completed' WHERE id = ?").run('hermes-weekly-self-understanding');
    db.prepare(
      `INSERT INTO messages_in
         (id, seq, kind, timestamp, status, process_after, recurrence, series_id, platform_id, channel_type, thread_id, content)
       VALUES
         ('hermes-weekly-self-understanding-next', 4, 'task', datetime('now'), 'pending', datetime('now'), '0 10 * * 0', 'hermes-weekly-self-understanding', NULL, NULL, NULL, ?)`,
    ).run(JSON.stringify({ prompt: 'follow-up', script: null }));
    db.close();

    const second = bootstrapHermes(createHostCapabilities(), hostInstall.timezone);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.insertedTaskIds).toEqual([]);

    const verifyDb = new Database(inboundDbPath('hermes_agent', first.sessionId));
    const row = verifyDb
      .prepare(
        `SELECT COUNT(*) AS count
           FROM messages_in
          WHERE series_id = ?
            AND status IN ('pending', 'paused', 'processing')`,
      )
      .get('hermes-weekly-self-understanding') as { count: number };
    verifyDb.close();
    expect(row.count).toBe(1);
  });
});
