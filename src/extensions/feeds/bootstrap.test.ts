import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-feed-bootstrap-test-${process.pid}` };
});

import { closeDb, createAgentGroup, getDb } from '../../shared/db/index.js';
import { inboundDbPath } from '../../core/session/session-manager.js';
import { bootstrapFeed } from './bootstrap.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
const bootstrap = () =>
  bootstrapFeed({ ...createHostCapabilities(), settings: hostExtensionSettings } as unknown as Parameters<
    typeof bootstrapFeed
  >[0]);

const TEST_DIR = `/tmp/nanoclaw-feed-bootstrap-test-${process.pid}`;

function now(): string {
  return new Date().toISOString();
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });

  initMigratedTestDb();

  createAgentGroup({
    id: 'feed_intel',
    name: 'Feed Intel',
    folder: 'feed_intel',
    created_at: now(),
  });
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('bootstrapFeed', () => {
  it('skips gracefully (no FK crash) when feed_intel is not provisioned yet — fresh DB must boot', () => {
    getDb().prepare("DELETE FROM agent_groups WHERE id = 'feed_intel'").run();
    expect(() => bootstrap()).not.toThrow();
    const result = bootstrap();
    expect(result.skipped).toBeTruthy();
    expect(result.sessionId).toBeNull();
    expect(result.insertedTaskIds).toEqual([]);
  });

  it('inserts hourly score and daily assemble recurrence rows on first call', () => {
    const result = bootstrap();

    expect(result.sessionId).toBeTruthy();
    expect(result.insertedTaskIds).toEqual(['feed_intel.hourly_score', 'feed_intel.daily_assemble']);

    const db = new Database(inboundDbPath('feed_intel', result.sessionId!));
    const rows = db
      .prepare(
        `SELECT id, kind, status, process_after, recurrence, series_id, channel_type, platform_id, thread_id, content
           FROM messages_in
          WHERE kind = 'task'
          ORDER BY id`,
      )
      .all() as Array<{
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
    }>;
    db.close();

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id)).toEqual(['feed_intel.daily_assemble', 'feed_intel.hourly_score']);

    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId['feed_intel.hourly_score'].series_id).toBe('feed_intel.hourly_score');
    expect(byId['feed_intel.hourly_score'].recurrence).toBe('0 8-23 * * *');
    expect(byId['feed_intel.daily_assemble'].series_id).toBe('feed_intel.daily_assemble');
    expect(byId['feed_intel.daily_assemble'].recurrence).toBe('0 22 * * *');

    for (const row of rows) {
      const processAfter = Date.parse(row.process_after);
      expect(Number.isNaN(processAfter)).toBe(false);
      expect(processAfter).toBeGreaterThan(Date.now());
    }

    for (const row of rows) {
      expect(row.channel_type).toBeNull();
      expect(row.platform_id).toBeNull();
      expect(row.thread_id).toBeNull();
    }

    expect(JSON.parse(byId['feed_intel.hourly_score'].content)).toMatchObject({
      kind: 'hourly_score',
      prompt: expect.stringContaining('Call read_feed_pending(limit=200)'),
      script: null,
      suppress_result_text: true,
    });
    const hourlyPrompt = JSON.parse(byId['feed_intel.hourly_score'].content).prompt as string;
    expect(hourlyPrompt).toContain('Score every returned item before ending the turn');
    expect(hourlyPrompt).toContain('write_feed_score once for EVERY returned item');
    expect(hourlyPrompt).not.toContain('limit=100');
    const dailyParsed = JSON.parse(byId['feed_intel.daily_assemble'].content) as {
      kind: string;
      prompt: string;
      script: null;
      suppress_result_text: boolean;
    };
    expect(dailyParsed).toMatchObject({
      kind: 'daily_assemble',
      script: null,
      suppress_result_text: true,
    });
    expect(dailyParsed.prompt).toContain('read_emitable_briefing_items');
    expect(dailyParsed.prompt).toContain('record_silent_briefing');
    expect(dailyParsed.prompt).toContain('rather than fixed sentence counts');
    expect(dailyParsed.prompt).toContain('source_item_ids');
    expect(dailyParsed.prompt).toContain('recent_events');
    expect(dailyParsed.prompt).toContain('soft targets, not quotas');
    expect(dailyParsed.prompt).not.toContain('silent=true');
    expect(dailyParsed.prompt).toMatch(/Never call read_feed_pool_today or read_recent_briefings/);
  });

  it('is idempotent and reuses the same backend session', () => {
    const first = bootstrap();
    const second = bootstrap();

    expect(second.sessionId).toBe(first.sessionId);
    expect(second.insertedTaskIds).toEqual([]);

    const db = new Database(inboundDbPath('feed_intel', first.sessionId!));
    const count = db.prepare("SELECT COUNT(*) AS count FROM messages_in WHERE kind = 'task'").get() as {
      count: number;
    };
    db.close();

    expect(count.count).toBe(2);
  });

  it('upgrades existing live feed recurrence rows to suppress plain result delivery', () => {
    const first = bootstrap();

    const db = new Database(inboundDbPath('feed_intel', first.sessionId!));
    db.prepare(
      `UPDATE messages_in
          SET content = ?
        WHERE id = 'feed_intel.hourly_score'`,
    ).run(JSON.stringify({ kind: 'hourly_score', prompt: '', script: null }));
    db.close();

    const second = bootstrap();
    expect(second.insertedTaskIds).toEqual([]);

    const verifyDb = new Database(inboundDbPath('feed_intel', first.sessionId!));
    const row = verifyDb.prepare(`SELECT content FROM messages_in WHERE id = 'feed_intel.hourly_score'`).get() as {
      content: string;
    };
    verifyDb.close();

    expect(JSON.parse(row.content)).toMatchObject({
      kind: 'hourly_score',
      prompt: expect.stringContaining('Call read_feed_pending(limit=200)'),
      script: null,
      suppress_result_text: true,
    });
  });
});
