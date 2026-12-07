import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-chronicle-bootstrap-test' };
});

import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../../shared/db/index.js';
import { upsertLogicalChannel, upsertLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { inboundDbPath } from '../../core/session/session-manager.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { bindChronicleHost, chronicleConfig } from './host.js';
import { bootstrapChronicle } from './bootstrap.js';
import {
  bootstrapChronicleCompilerTasks,
  CHRONICLE_COMPILER_GROUP_ID,
  CHRONICLE_COMPILER_PROMPT,
  CHRONICLE_COMPILER_RECURRENCE,
  LEGACY_CHRONICLE_COMPILER_PROMPT,
} from './compiler.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-chronicle-bootstrap-test';

function now(): string {
  return new Date().toISOString();
}

beforeEach(() => {
  bindChronicleHost(createHostCapabilities());
  chronicleConfig.set({ install: hostInstall, settings: hostExtensionSettings });
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });

  initMigratedTestDb();

  createAgentGroup({
    id: 'chronicle_agent',
    name: '修史官',
    folder: 'chronicle_agent',
    created_at: now(),
  });
  createMessagingGroup({
    id: 'mg-telegram',
    channel_type: 'telegram',
    platform_id: 'telegram:-1001',
    name: 'Private Life',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  upsertLogicalChannel({
    id: 'chronicle',
    name: 'Chronicle',
    kind: 'front',
    agent_group_id: 'chronicle_agent',
    created_at: now(),
  });
  upsertLogicalChannelBinding({
    id: 'lcb-chronicle',
    logical_channel_id: 'chronicle',
    channel_type: 'telegram',
    platform_id: 'telegram:-1001',
    thread_id: 'telegram:-1001:9',
    role: 'primary',
    created_at: now(),
  });
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('bootstrapChronicle', () => {
  it('skips gracefully (does not throw) when chronicle is not wired yet — a fresh/un-wired DB must boot', () => {
    getDb().prepare("DELETE FROM logical_channel_bindings WHERE logical_channel_id = 'chronicle'").run();
    getDb().prepare("DELETE FROM logical_channels WHERE id = 'chronicle'").run();

    expect(() => bootstrapChronicle()).not.toThrow();
    const result = bootstrapChronicle();
    expect(result.skipped).toBeTruthy();
    expect(result.sessionId).toBeNull();
    expect(result.retiredSeries).toEqual([]);
  });

  it('still throws on a wrong-owner chronicle channel (genuine misconfiguration, not a fresh-DB state)', () => {
    createAgentGroup({ id: 'other_agent', name: 'other', folder: 'other', created_at: now() });
    getDb().prepare("UPDATE logical_channels SET agent_group_id = 'other_agent' WHERE id = 'chronicle'").run();
    expect(() => bootstrapChronicle()).toThrow(/must be owned by/);
  });

  it('creates the logical-channel session idempotently and seeds no recurring task', () => {
    const first = bootstrapChronicle();
    const second = bootstrapChronicle();

    expect(first.sessionId).toBe(second.sessionId);
    expect(first.retiredSeries).toEqual([]);

    const db = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    const count = db.prepare(`SELECT COUNT(*) AS n FROM messages_in WHERE kind = 'task'`).get() as { n: number };
    db.close();
    expect(count.n).toBe(0);
  });

  it('retires the weekly look-back series, including completed rows that still recur', () => {
    const first = bootstrapChronicle();
    const db = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    const insert = db.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, status, tries, recurrence, series_id, content, process_after)
       VALUES (?, ?, datetime('now'), 'task', ?, 0, '0 10 * * 0', 'chronicle-weekly-review', '{"prompt":"weekly"}', datetime('now'))`,
    );
    insert.run('chronicle-weekly-review', 990, 'completed');
    insert.run('task-weekly-next', 992, 'pending');
    db.close();

    const second = bootstrapChronicle();
    expect(second.retiredSeries).toEqual([{ seriesId: 'chronicle-weekly-review', rows: 2 }]);

    const checkDb = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    const rows = checkDb
      .prepare(`SELECT status, recurrence FROM messages_in WHERE series_id = 'chronicle-weekly-review' ORDER BY seq`)
      .all();
    checkDb.close();
    expect(rows).toEqual([
      { status: 'completed', recurrence: null },
      { status: 'completed', recurrence: null },
    ]);
  });

  it('cancels a pre-existing live clarification-summary series (retired → host surfacer)', () => {
    const first = bootstrapChronicle();
    const db = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    db.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, status, tries, recurrence, series_id, content, process_after)
       VALUES ('chronicle-clarification-summary-daily', 999, datetime('now'), 'task', 'pending', 0, '30 21 * * *',
               'chronicle-clarification-summary-daily', '{"prompt":"legacy"}', datetime('now'))`,
    ).run();
    db.close();

    bootstrapChronicle();

    const checkDb = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    const row = checkDb
      .prepare(`SELECT status, recurrence FROM messages_in WHERE series_id = ?`)
      .get('chronicle-clarification-summary-daily') as { status: string; recurrence: string | null };
    checkDb.close();

    expect(row.status).toBe('completed');
    expect(row.recurrence).toBeNull();
  });

  it('retires both foreground compiler series while preserving the backend compiler', () => {
    const compilerSessionId = bootstrapChronicleCompilerTasks();
    expect(compilerSessionId).toBeTruthy();
    const first = bootstrapChronicle();
    const db = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    db.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, status, tries, recurrence, series_id, content, process_after)
       VALUES (?, 998, datetime('now'), 'task', 'pending', 0, ?, ?, ?, datetime('now'))`,
    ).run(
      'task-1784215230057-feaafglq',
      CHRONICLE_COMPILER_RECURRENCE,
      'task-1784215230057-feaafglq',
      JSON.stringify({ prompt: LEGACY_CHRONICLE_COMPILER_PROMPT, script: null }),
    );
    db.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, status, tries, recurrence, series_id, content, process_after)
       VALUES (?, 997, datetime('now'), 'task', 'completed', 0, ?, ?, ?, datetime('now'))`,
    ).run(
      'task-1784215230057-feaafglq-old',
      CHRONICLE_COMPILER_RECURRENCE,
      'task-1784215230057-feaafglq',
      JSON.stringify({ prompt: CHRONICLE_COMPILER_PROMPT, script: null }),
    );
    db.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, status, tries, recurrence, series_id, content, process_after)
       VALUES (?, 999, datetime('now'), 'task', 'pending', 0, ?, ?, ?, datetime('now'))`,
    ).run(
      'chronicle-compiler-2h',
      CHRONICLE_COMPILER_RECURRENCE,
      'chronicle-compiler-2h',
      JSON.stringify({ prompt: CHRONICLE_COMPILER_PROMPT, script: null, suppress_result_text: true }),
    );
    db.close();

    bootstrapChronicle();

    const checkDb = new Database(inboundDbPath('chronicle_agent', first.sessionId!));
    const rows = checkDb
      .prepare(`SELECT series_id, status, recurrence FROM messages_in WHERE series_id IN (?, ?) ORDER BY seq`)
      .all('task-1784215230057-feaafglq', 'chronicle-compiler-2h') as Array<{
      series_id: string;
      status: string;
      recurrence: string | null;
    }>;
    checkDb.close();

    expect(rows).toEqual([
      { series_id: 'task-1784215230057-feaafglq', status: 'completed', recurrence: null },
      { series_id: 'task-1784215230057-feaafglq', status: 'completed', recurrence: null },
      { series_id: 'chronicle-compiler-2h', status: 'completed', recurrence: null },
    ]);

    const compilerDb = new Database(inboundDbPath(CHRONICLE_COMPILER_GROUP_ID, compilerSessionId!));
    const backendRow = compilerDb
      .prepare(`SELECT status, recurrence FROM messages_in WHERE series_id = ?`)
      .get('chronicle-compiler-2h') as { status: string; recurrence: string | null };
    compilerDb.close();

    expect(backendRow).toEqual({ status: 'pending', recurrence: CHRONICLE_COMPILER_RECURRENCE });
  });
});
