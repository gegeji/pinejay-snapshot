import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { applyMigrations } from '../feeds/migrations/index.js';
import { deliverEmailDigest, type EmailDeliveryDeps } from './delivery.js';

describe('deliverEmailDigest', () => {
  it('projects ordinary source notifications on text channels without leaking urgent items', async () => {
    const deliver = vi.fn().mockResolvedValue('message-1');
    const cacheMessage = vi.fn();
    await deliverEmailDigest('email-digest', 'old full payload including urgent A', {
      document: {
        id: 'test',
        title: '邮件摘要',
        overview: 'all sources',
        items: [
          { id: '1', ordinal: 1, title: 'urgent A', body: 'urgent A content', sourceIds: [1] },
          { id: '2', ordinal: 2, title: 'ordinary B', body: 'ordinary B content', sourceIds: [2] },
        ],
      },
      notificationSourceIds: [2],
      getBinding: () => ({ channel_type: 'test', platform_id: 'chat-1', thread_id: null }),
      getAdapter: () => ({ deliver }),
      cacheMessage,
      recordEvent: () => {},
    });
    const text = JSON.parse(deliver.mock.calls[0][4]).text;
    expect(text).not.toContain('urgent A');
    expect(text).toContain('第 2 项 · ordinary B');
    expect(cacheMessage.mock.calls[0][0].text).toBe(text);
  });
  it('rebinds an edited urgent message to its final document and preserves same-document retries', async () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const deps: EmailDeliveryDeps = {
      readerDb: db,
      getBinding: () => ({ channel_type: 'telegram', platform_id: 'telegram:123', thread_id: null }),
      getAdapter: () => ({ deliver: vi.fn().mockResolvedValue('123:99') }),
      cacheMessage: () => {},
      recordEvent: () => {},
    };
    await deliverEmailDigest('email-digest', 'Urgent source', deps);
    const old = (db.prepare('SELECT document_id FROM email_reading_messages').get() as { document_id: string })
      .document_id;
    const document = {
      id: 'erd_final',
      title: 'Summary',
      overview: '',
      items: [{ id: '1', ordinal: 1, title: 'Account', body: 'Structured', sourceIds: [1] }],
    };
    db.prepare(
      'INSERT INTO email_digest_readers(id,logical_channel_id,content_md,cards_json,created_at,document_json,source_key) VALUES(?,?,?,?,?,?,?)',
    ).run(document.id, 'email-digest', 'Summary', '[]', new Date().toISOString(), JSON.stringify(document), 'final');
    await deliverEmailDigest('email-digest', 'Summary', { ...deps, document, updatePlatformMessageId: '123:99' });
    expect(
      (db.prepare('SELECT document_id FROM email_reading_messages').get() as { document_id: string }).document_id,
    ).toBe(document.id);
    expect(old).not.toBe(document.id);
    db.prepare('UPDATE email_reading_messages SET position_json=?').run(
      JSON.stringify({ view: 'original', item: 0, page: 2 }),
    );
    await deliverEmailDigest('email-digest', 'Summary', { ...deps, document, updatePlatformMessageId: '123:99' });
    expect(
      JSON.parse(
        (db.prepare('SELECT position_json FROM email_reading_messages').get() as { position_json: string })
          .position_json,
      ).page,
    ).toBe(2);
    db.close();
  });
  it('delivers a text digest to the configured logical channel binding', async () => {
    const deliver = vi.fn().mockResolvedValue('telegram-message-1');
    const deps: EmailDeliveryDeps = {
      getBinding: () => ({
        channel_type: 'telegram',
        platform_id: 'chat-1',
        thread_id: 'topic-99',
      }),
      getAdapter: () => ({ deliver }),
    };

    await expect(deliverEmailDigest('email-digest', 'Email summary', deps)).resolves.toBe('telegram-message-1');
    expect(deliver).toHaveBeenCalledWith(
      'telegram',
      'chat-1',
      'topic-99',
      'chat',
      JSON.stringify({ text: 'Email summary' }),
    );
  });

  it('delivers Telegram email digests as a mobile card reader when readerDb is supplied', async () => {
    const db = new Database(':memory:');
    applyMigrations(db);
    const deliver = vi.fn().mockResolvedValue('telegram-message-1');
    const deps: EmailDeliveryDeps = {
      getBinding: () => ({
        channel_type: 'telegram',
        platform_id: 'chat-1',
        thread_id: 'topic-99',
      }),
      getAdapter: () => ({ deliver }),
      readerDb: db,
      now: () => '2026-06-02T10:00:00.000Z',
    };

    await expect(
      deliverEmailDigest('email-digest', ['邮件摘要', '', '1. VecBench', 'High signal'].join('\n'), deps),
    ).resolves.toBe('telegram-message-1');

    const content = JSON.parse(deliver.mock.calls[0]![4] as string) as {
      text: string;
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    expect(content.text).toContain('邮件摘要');
    expect(content.text).toContain('第 1 / 1 项');
    expect(content.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
      expect.stringMatching(/^rr:erd-\d+-[a-z0-9]{8}:collapse:0$/),
    ]);
  });

  it('throws when the logical channel is not bound', async () => {
    await expect(
      deliverEmailDigest('email-digest', 'Email summary', {
        getBinding: () => null,
        getAdapter: () => ({
          deliver: vi.fn(),
        }),
      }),
    ).rejects.toThrow('email logical channel is not bound: email-digest');
  });

  it('caches the outbound digest and emits delivery.delivered after a successful send', async () => {
    const deliver = vi.fn().mockResolvedValue('telegram-message-7');
    const cacheMessage = vi.fn();
    const recordEvent = vi.fn();
    const deps: EmailDeliveryDeps = {
      getBinding: () => ({
        channel_type: 'telegram',
        platform_id: 'chat-1',
        thread_id: 'topic-99',
      }),
      getAdapter: () => ({ deliver }),
      cacheMessage,
      recordEvent,
      now: () => '2026-06-12T09:00:00.000Z',
    };

    await expect(deliverEmailDigest('email-digest', 'Email summary', deps)).resolves.toBe('telegram-message-7');

    expect(cacheMessage).toHaveBeenCalledWith({
      channel_type: 'telegram',
      platform_id: 'chat-1',
      thread_id: 'topic-99',
      platform_message_id: 'telegram-message-7',
      sender: 'Claw',
      text: 'Email summary',
      direction: 'outbound',
      timestamp: '2026-06-12T09:00:00.000Z',
    });
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(recordEvent.mock.calls[0]![0]).toMatchObject({
      severity: 'info',
      summary: 'Message delivered',
      detail: {
        kind: 'delivery.delivered',
        messageId: 'email-digest:email-digest',
        channelType: 'telegram',
        latencyMs: 0,
        attempts: 1,
      },
    });
  });

  it('does not record observability when the adapter returns no platform id', async () => {
    const deliver = vi.fn().mockResolvedValue(undefined);
    const cacheMessage = vi.fn();
    const recordEvent = vi.fn();

    await expect(
      deliverEmailDigest('email-digest', 'Email summary', {
        getBinding: () => ({
          channel_type: 'telegram',
          platform_id: 'chat-1',
          thread_id: null,
        }),
        getAdapter: () => ({ deliver }),
        cacheMessage,
        recordEvent,
      }),
    ).resolves.toBeUndefined();

    expect(cacheMessage).not.toHaveBeenCalled();
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it('still emits delivery.delivered when the cache write throws', async () => {
    const deliver = vi.fn().mockResolvedValue('telegram-message-8');
    const cacheMessage = vi.fn(() => {
      throw new Error('central db not initialized');
    });
    const recordEvent = vi.fn();

    await expect(
      deliverEmailDigest('email-digest', 'Email summary', {
        getBinding: () => ({
          channel_type: 'telegram',
          platform_id: 'chat-1',
          thread_id: null,
        }),
        getAdapter: () => ({ deliver }),
        cacheMessage,
        recordEvent,
      }),
    ).resolves.toBe('telegram-message-8');

    expect(recordEvent).toHaveBeenCalledTimes(1);
  });
});
