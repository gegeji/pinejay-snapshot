import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: `/tmp/nanoclaw-weather-wechat-copy-test-${process.pid}` };
});

import { readHostOutboundPending, sessionDir } from '../../core/session/session-manager.js';
import { closeDb, getDb, initTestDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { bindWeatherHost, type WeatherHost } from './host.js';
import { configureWechatMirror, mirrorWeatherToWechat, wechatMirrorId } from './wechat-copy.js';
import type { WeatherAlertMonitor } from './types.js';

const TEST_DIR = `/tmp/nanoclaw-weather-wechat-copy-test-${process.pid}`;
const monitor = { agent_group_id: 'weather-group', session_id: 'session-1' } as unknown as WeatherAlertMonitor;
const files = [{ filename: 'digest.png', bytes: Buffer.from('image') }];

interface Sent {
  id: string;
  platformId: string;
  channelType: string;
  content: string;
  files?: Array<{ filename: string }>;
}
const sent: Sent[] = [];
const events: Array<{ severity: string; detail: Record<string, unknown> }> = [];
let failSend: Error | null = null;

function addChat(id: string, platformId: string, isGroup = 0, channelType = 'wechat'): void {
  getDb()
    .prepare(
      `INSERT INTO messaging_groups (id, channel_type, platform_id, is_group, created_at) VALUES (?, ?, ?, ?, '2026-01-01')`,
    )
    .run(id, channelType, platformId, isGroup);
}

function addOwner(userId: string): void {
  getDb().prepare(`INSERT INTO users (id, kind, created_at) VALUES (?, 'wechat', '2026-01-01')`).run(userId);
  getDb()
    .prepare(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_at) VALUES (?, 'owner', NULL, '2026-01-01')`,
    )
    .run(userId);
}

function mirror(sourceId = 'weather-daily-1', plainText = '坪山区：晴') {
  mirrorWeatherToWechat(monitor, { scope: 'digest', sourceId, plainText: () => plainText, files });
}

function destinations() {
  return getDb().prepare(`SELECT agent_group_id, target_id FROM agent_destinations`).all();
}

beforeEach(() => {
  runMigrations(initTestDb());
  getDb()
    .prepare(`INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('weather-group', 'w', 'w', '2026-01-01')`)
    .run();
  sent.length = 0;
  events.length = 0;
  failSend = null;
  configureWechatMirror('true');
  bindWeatherHost({
    messages: {
      queued: (_group: string, _session: string, id: string) => sent.some((message) => message.id === id),
      send: (_group: string, _session: string, message: Sent) => {
        if (failSend) throw failSend;
        sent.push(message);
        return { messageId: message.id, created: true };
      },
    },
    recordEvent: (event: (typeof events)[number]) => events.push(event),
  } as unknown as WeatherHost);
});
afterEach(() => {
  closeDb();
  configureWechatMirror(undefined);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('weather copy to the owner WeChat chat', () => {
  it('sends nothing while the setting is off', () => {
    configureWechatMirror(undefined);
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    mirror();
    expect(sent).toHaveLength(0);
    expect(events).toHaveLength(0);
    expect(destinations()).toHaveLength(0);
  });

  it('writes the images first and the plain text second to the owner private chat', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    addChat('mg-group', 'wechat:room-1', 1);
    addChat('mg-other', 'wechat:stranger');
    addChat('mg-telegram', 'wechat:owner-1', 0, 'telegram');
    mirror('weather-daily-1', '坪山区：晴');
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ platformId: 'wechat:owner-1', channelType: 'wechat' });
    expect(sent[1]).toMatchObject({ platformId: 'wechat:owner-1', channelType: 'wechat' });
    expect(JSON.parse(sent[0].content)).toEqual({ files: ['digest.png'] });
    expect(sent[0].files).toEqual([{ filename: 'digest.png', data: Buffer.from('image') }]);
    expect(JSON.parse(sent[1].content)).toEqual({ text: '坪山区：晴' });
    expect(sent[1].files).toEqual([]);
    expect(sent[0].id).toBe(`${wechatMirrorId('weather-daily-1', 'mg-1')}-images`);
    expect(sent[1].id).toBe(`${wechatMirrorId('weather-daily-1', 'mg-1')}-text`);
    expect([sent[0].id, sent[1].id].sort()).toEqual([sent[0].id, sent[1].id]);
    expect(events.map((event) => event.detail)).toEqual([{ kind: 'weather.wechat-mirror-queued', scope: 'digest' }]);
  });

  it('derives a stable id from the source id and the target, and queues a retry once', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    expect(wechatMirrorId('a', 'mg-1')).toBe(wechatMirrorId('a', 'mg-1'));
    expect(wechatMirrorId('a', 'mg-1')).not.toBe(wechatMirrorId('b', 'mg-1'));
    expect(wechatMirrorId('a', 'mg-1')).not.toBe(wechatMirrorId('a', 'mg-2'));
    mirror('weather-daily-1');
    mirror('weather-daily-1');
    expect(sent).toHaveLength(2);
    mirror('weather-daily-2');
    expect(sent).toHaveLength(4);
  });

  it('opens only that chat to the weather group, once', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    mirror('weather-daily-1');
    mirror('weather-daily-2');
    expect(destinations()).toEqual([{ agent_group_id: 'weather-group', target_id: 'mg-1' }]);
  });

  it('keeps an existing authorization instead of adding another', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    getDb()
      .prepare(
        `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at) VALUES ('weather-group', 'wired', 'channel', 'mg-1', '2026-01-01')`,
      )
      .run();
    mirror();
    expect(destinations()).toHaveLength(1);
  });

  it('records an event and sends nothing when the owner has no private WeChat chat', () => {
    addOwner('wechat:owner-1');
    addChat('mg-group', 'wechat:room-1', 1);
    addChat('mg-other', 'wechat:stranger');
    expect(() => mirror()).not.toThrow();
    expect(sent).toHaveLength(0);
    expect(destinations()).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      severity: 'warn',
      detail: { kind: 'weather.wechat-mirror-failed', scope: 'digest', reason: 'no-target' },
    });
  });

  it('records an event and does not guess when the owner has several private WeChat chats', () => {
    addOwner('wechat:owner-1');
    addOwner('wechat:owner-2');
    addChat('mg-1', 'wechat:owner-1');
    addChat('mg-2', 'wechat:owner-2');
    mirror();
    expect(sent).toHaveLength(0);
    expect(destinations()).toHaveLength(0);
    expect(events[0].detail).toMatchObject({ kind: 'weather.wechat-mirror-failed', reason: 'multiple-targets' });
  });

  it('turns a failed write into an event and never throws', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    failSend = new Error('outbox unavailable');
    expect(() => mirror()).not.toThrow();
    expect(events[0].detail).toMatchObject({
      kind: 'weather.wechat-mirror-failed',
      reason: 'send-failed',
      error: 'outbox unavailable',
    });
  });

  it('sends only the text without images, and only the images without text', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    mirrorWeatherToWechat(monitor, { scope: 'alert', sourceId: 'a', plainText: () => '文字', files: [] });
    expect(sent.map((m) => JSON.parse(m.content))).toEqual([{ text: '文字' }]);
    sent.length = 0;
    mirrorWeatherToWechat(monitor, { scope: 'digest', sourceId: 'b', plainText: () => '', files });
    expect(sent.map((m) => JSON.parse(m.content))).toEqual([{ files: ['digest.png'] }]);
  });

  it('does not read the text or write anything for an empty copy', () => {
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
    mirrorWeatherToWechat(monitor, { scope: 'alert', sourceId: 'x', plainText: () => '', files: [] });
    expect(sent).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});

describe('weather copy to the owner WeChat chat through the Host outbound queue', () => {
  let real: WeatherAlertMonitor;
  let sessionId: string;

  beforeEach(() => {
    const host = createHostCapabilities();
    sessionId = host.sessions.resolve('weather-group', { kind: 'backend' }).sessionId;
    real = { agent_group_id: 'weather-group', session_id: sessionId } as unknown as WeatherAlertMonitor;
    bindWeatherHost({
      messages: host.messages,
      recordEvent: (event: (typeof events)[number]) => events.push(event),
    } as unknown as WeatherHost);
    addOwner('wechat:owner-1');
    addChat('mg-1', 'wechat:owner-1');
  });

  function queued() {
    return readHostOutboundPending('weather-group', sessionId).map((entry) => ({
      id: entry.message.id,
      channelType: entry.message.channel_type,
      content: JSON.parse(entry.message.content) as Record<string, unknown>,
    }));
  }

  it('queues the digest images and then its text, with the images in the outbox', () => {
    mirrorWeatherToWechat(real, { scope: 'digest', sourceId: 'weather-daily-1', plainText: () => '坪山区：晴', files });
    expect(events.map((event) => event.detail)).toEqual([{ kind: 'weather.wechat-mirror-queued', scope: 'digest' }]);
    const rows = queued();
    expect(rows.map((row) => row.content)).toEqual([{ files: ['digest.png'] }, { text: '坪山区：晴' }]);
    expect(rows.every((row) => row.channelType === 'wechat')).toBe(true);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    expect(rows.some((row) => row.id === 'weather-daily-1')).toBe(false);
    expect(fs.readFileSync(`${sessionDir('weather-group', sessionId)}/outbox/${rows[0].id}/digest.png`, 'utf8')).toBe(
      'image',
    );

    mirrorWeatherToWechat(real, { scope: 'digest', sourceId: 'weather-daily-1', plainText: () => '坪山区：晴', files });
    expect(queued()).toHaveLength(2);
  });

  it('queues a text-only warning copy and a warning copy with images', () => {
    mirrorWeatherToWechat(real, {
      scope: 'alert',
      sourceId: 'weather-alert-1',
      plainText: () => '新增暴雨黄色预警',
      files: [],
    });
    mirrorWeatherToWechat(real, {
      scope: 'alert',
      sourceId: 'weather-alert-2',
      plainText: () => '新增大风蓝色预警',
      files,
    });
    expect(events.map((event) => event.detail)).toEqual([
      { kind: 'weather.wechat-mirror-queued', scope: 'alert' },
      { kind: 'weather.wechat-mirror-queued', scope: 'alert' },
    ]);
    expect(queued().map((row) => row.content)).toEqual(
      expect.arrayContaining([{ text: '新增暴雨黄色预警' }, { files: ['digest.png'] }, { text: '新增大风蓝色预警' }]),
    );
    expect(queued()).toHaveLength(3);
  });

  it('still queues the text when the images cannot be written, and records the failure', () => {
    mirrorWeatherToWechat(real, {
      scope: 'digest',
      sourceId: 'weather-daily-1',
      plainText: () => '坪山区：晴',
      files: [{ filename: '../digest.png', bytes: Buffer.from('image') }],
    });
    expect(queued().map((row) => row.content)).toEqual([{ text: '坪山区：晴' }]);
    expect(events.map((event) => event.detail)).toEqual([
      {
        kind: 'weather.wechat-mirror-failed',
        scope: 'digest',
        reason: 'send-failed',
        error: 'Unsafe Host outbox identity',
      },
    ]);
  });
});
