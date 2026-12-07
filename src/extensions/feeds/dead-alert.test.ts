import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordFetchFailure } from './backoff.js';
import { closeFeedDb, openFeedDb } from './db.js';
import { notifyDeadSource, renderDeadAlertText } from './dead-alert.js';
import { isCurrentDeadAlert } from './dead-alert-state.js';
import { insertSource } from './queries.js';
import { log } from '../../shared/log.js';

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openFeedDb>;

const NOW = new Date('2026-05-12T14:00:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-feed-dead-alert-'));
  dbPath = path.join(tmpDir, 'feed.db');
  db = openFeedDb(dbPath);
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('renderDeadAlertText', () => {
  it('renders the markdown alert with display name, fails count and error', () => {
    const text = renderDeadAlertText(
      { id: 91, kind: 'x_user', identifier: '@yetone', display_name: 'Yetone X' },
      { consecutive_fails: 5, last_fetch_error: 'X GraphQL Playwright runner is not configured', last_fetch_at: null },
    );

    expect(text).toContain('⚠️ Feed 源进入 dead 状态');
    expect(text).toContain('类型：`x_user`');
    expect(text).toContain('标识：`Yetone X`');
    expect(text).toContain('连续失败：5 次');
    expect(text).toContain('Playwright runner is not configured');
    expect(text).not.toContain('UPDATE feed_state');
    expect(text).toContain('自动重试');
  });

  it('falls back to identifier when display_name is empty', () => {
    const text = renderDeadAlertText(
      { id: 96, kind: 'podcast', identifier: 'https://example.test/feed.xml', display_name: null },
      { consecutive_fails: 5, last_fetch_error: null, last_fetch_at: null },
    );

    expect(text).toContain('标识：`https://example.test/feed.xml`');
    expect(text).toContain('最后错误：(无)');
  });

  it('truncates oversized last_fetch_error to keep alerts chat-friendly', () => {
    const long = 'X'.repeat(5_000);
    const text = renderDeadAlertText(
      { id: 1, kind: 'rss', identifier: 'https://example.test', display_name: null },
      { consecutive_fails: 7, last_fetch_error: long, last_fetch_at: null },
    );

    expect(text.length).toBeLessThan(1_500);
  });
});

describe('notifyDeadSource', () => {
  it('queues a host-synthesized chat message to feed_intel via injected deps', () => {
    const sourceId = insertSource(db, { kind: 'x_user', identifier: '@karpathy' });
    for (let i = 0; i < 5; i++) recordFetchFailure(db, sourceId, new Error('cookies expired'));

    const writeOutbound = vi.fn();
    notifyDeadSource(db, sourceId, {
      resolveTarget: () => ({ channel_type: 'telegram', platform_id: 'telegram:123', thread_id: null }),
      resolveSessionId: () => 'sess-test-feed_intel',
      writeOutbound,
      now: NOW,
    });

    expect(writeOutbound).toHaveBeenCalledTimes(1);
    const [agentGroupId, sessionId, message] = writeOutbound.mock.calls[0];
    expect(agentGroupId).toBe('feed_intel');
    expect(sessionId).toBe('sess-test-feed_intel');
    expect(message.kind).toBe('chat');
    expect(message.channelType).toBe('telegram');
    expect(message.platformId).toBe('telegram:123');
    expect(message.id).toBe(`feed-dead-alert-${sourceId}-${NOW.getTime()}`);

    const payload = JSON.parse(message.content);
    expect(payload.text).toContain('⚠️ Feed 源进入 dead 状态');
    expect(payload.text).toContain('@karpathy');
    expect(payload.text).toContain('cookies expired');
    expect(payload.inline_keyboard).toEqual([
      [
        {
          text: '立即重试',
          callback_data: `fr:${sourceId}`,
        },
      ],
    ]);
  });

  it('logs a warning and skips delivery when the source row is missing', () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const writeOutbound = vi.fn();

    notifyDeadSource(db, 9999, {
      resolveTarget: () => ({ channel_type: 'telegram', platform_id: 'p', thread_id: null }),
      resolveSessionId: () => 'sess-x',
      writeOutbound,
    });

    expect(writeOutbound).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('swallows resolveTarget errors so the orchestrator tick is not poisoned', () => {
    const sourceId = insertSource(db, { kind: 'rss', identifier: 'https://x.test' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const writeOutbound = vi.fn();

    notifyDeadSource(db, sourceId, {
      resolveTarget: () => {
        throw new Error('logical channel binding missing');
      },
      resolveSessionId: () => 'sess-x',
      writeOutbound,
    });

    expect(writeOutbound).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('isCurrentDeadAlert', () => {
  it('returns true only while the source is still dead', () => {
    const sourceId = insertSource(db, { kind: 'x_home', identifier: 'home' });
    for (let i = 0; i < 5; i++) recordFetchFailure(db, sourceId, new Error('timeline response missing'));

    const messageId = `feed-dead-alert-${sourceId}-${NOW.getTime()}`;
    expect(isCurrentDeadAlert(db, messageId)).toBe(true);

    db.prepare(
      `UPDATE feed_state
          SET last_fetch_status='ok',
              consecutive_fails=0,
              last_fetch_error=NULL,
              next_fetch_at=NULL
        WHERE source_id = ?`,
    ).run(sourceId);

    expect(isCurrentDeadAlert(db, messageId)).toBe(false);
  });

  it('treats non-feed-dead-alert ids as current', () => {
    expect(isCurrentDeadAlert(db, 'feed-digest-123')).toBe(true);
  });
});
