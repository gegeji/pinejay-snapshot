import { afterEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import { getCachedMessage, upsertCachedMessage } from './message-cache.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

afterEach(() => {
  closeDb();
});

describe('message cache', () => {
  it('stores and retrieves a minimal platform message projection', () => {
    initMigratedTestDb();

    upsertCachedMessage({
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: 'topic-456',
      platform_message_id: 'msg-789',
      sender: 'alice',
      text: 'hello from telegram',
      direction: 'outbound',
      timestamp: '2026-05-03T01:02:03.000Z',
    });

    const row = getCachedMessage({
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: 'topic-456',
      platform_message_id: 'msg-789',
    });

    expect(row?.sender).toBe('alice');
    expect(row?.text).toBe('hello from telegram');
    expect(row?.direction).toBe('outbound');
  });

  it('handles null thread ids', () => {
    initMigratedTestDb();

    upsertCachedMessage({
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: null,
      platform_message_id: 'msg-790',
      sender: null,
      text: 'root chat message',
      direction: 'inbound',
      timestamp: '2026-05-03T01:02:04.000Z',
    });
    upsertCachedMessage({
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: null,
      platform_message_id: 'msg-790',
      sender: null,
      text: 'updated root chat message',
      direction: 'inbound',
      timestamp: '2026-05-03T01:02:05.000Z',
    });

    const row = getCachedMessage({
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: null,
      platform_message_id: 'msg-790',
    });

    expect(row).toMatchObject({
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: null,
      platform_message_id: 'msg-790',
      text: 'updated root chat message',
    });
    const count = getDb()
      .prepare(
        `SELECT COUNT(*) AS count FROM message_cache
          WHERE channel_type = 'telegram'
            AND platform_id = 'chat-123'
            AND thread_id IS NULL
            AND platform_message_id = 'msg-790'`,
      )
      .get() as { count: number };

    expect(count.count).toBe(1);
  });

  it('keeps null and empty string thread ids distinct', () => {
    initMigratedTestDb();

    const key = {
      channel_type: 'telegram',
      platform_id: 'chat-123',
      platform_message_id: 'msg-792',
    };

    upsertCachedMessage({
      ...key,
      thread_id: null,
      sender: null,
      text: 'null-thread',
      direction: 'inbound',
      timestamp: '2026-05-03T01:02:07.000Z',
    });
    upsertCachedMessage({
      ...key,
      thread_id: '',
      sender: null,
      text: 'empty-thread',
      direction: 'inbound',
      timestamp: '2026-05-03T01:02:08.000Z',
    });

    expect(getCachedMessage({ ...key, thread_id: null })?.text).toBe('null-thread');
    expect(getCachedMessage({ ...key, thread_id: '' })?.text).toBe('empty-thread');
  });

  it('updates an existing row on upsert', () => {
    initMigratedTestDb();

    const key = {
      channel_type: 'telegram',
      platform_id: 'chat-123',
      thread_id: 'topic-456',
      platform_message_id: 'msg-791',
    };

    upsertCachedMessage({
      ...key,
      sender: 'alice',
      text: 'before',
      direction: 'inbound',
      timestamp: '2026-05-03T01:02:05.000Z',
    });
    upsertCachedMessage({
      ...key,
      sender: 'alice',
      text: 'after',
      direction: 'outbound',
      timestamp: '2026-05-03T01:02:06.000Z',
    });

    const row = getCachedMessage(key);

    expect(row?.text).toBe('after');
    expect(row?.direction).toBe('outbound');
    expect(row?.timestamp).toBe('2026-05-03T01:02:06.000Z');
  });
});
