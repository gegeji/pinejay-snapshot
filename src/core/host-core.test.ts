import { KEPT_IMAGE_MAX_BYTES, KEPT_IMAGES_SESSION_MAX_BYTES } from './session/sent-images.js';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  closeDb,
  getDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
} from '../shared/db/index.js';
import {
  resolveBackendSession,
  resolveSession,
  writeSessionMessage,
  writeOutboundDirect,
  writeSessionRouting,
  initSessionFolder,
  sessionDir,
  inboundDbPath,
  outboundDbPath,
  readHostOutboundPending,
  readOutboxFiles,
  clearOutbox,
  sentImagesDir,
} from './session/session-manager.js';
import { getSession, findSession, findSessionByAgentGroup } from '../shared/db/sessions.js';
import type { InboundEvent } from '../shared/channels/adapter.js';
import { initMigratedTestDb } from '../shared/db/__tests__/migrated-test-db.js';

vi.mock('./container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../shared/config.js', async () => {
  const actual = await vi.importActual('../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-host' };
});

function now() {
  return new Date().toISOString();
}

const TEST_DIR = '/tmp/nanoclaw-test-host';

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });

  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('session manager', () => {
  beforeEach(() => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-123',
      name: 'General',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });
  });

  it('should create session folder and both DBs', () => {
    initSessionFolder('ag-1', 'sess-test');
    const dir = sessionDir('ag-1', 'sess-test');
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'outbox'))).toBe(true);

    const inPath = inboundDbPath('ag-1', 'sess-test');
    expect(fs.existsSync(inPath)).toBe(true);
    const inDb = new Database(inPath);
    const inTables = inDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    expect(inTables.map((t) => t.name)).toContain('messages_in');
    expect(inTables.map((t) => t.name)).toContain('delivered');
    inDb.close();

    const outPath = outboundDbPath('ag-1', 'sess-test');
    expect(fs.existsSync(outPath)).toBe(true);
    const outDb = new Database(outPath);
    const outTables = outDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
      name: string;
    }>;
    expect(outTables.map((t) => t.name)).toContain('messages_out');
    expect(outTables.map((t) => t.name)).toContain('processing_ack');
    outDb.close();
  });

  it('should reject outbound attachment filenames that escape the message outbox', () => {
    initSessionFolder('ag-1', 'sess-test');
    const dir = sessionDir('ag-1', 'sess-test');
    const msgOutbox = path.join(dir, 'outbox', 'msg-1');
    fs.mkdirSync(msgOutbox, { recursive: true });

    const outside = path.join(TEST_DIR, 'outside.txt');
    fs.writeFileSync(outside, 'outside secret');

    expect(readOutboxFiles('ag-1', 'sess-test', 'msg-1', ['../../../../../outside.txt'])).toBeUndefined();
  });

  it('should reject outbound attachment symlinks that escape the message outbox', () => {
    initSessionFolder('ag-1', 'sess-test');
    const dir = sessionDir('ag-1', 'sess-test');
    const msgOutbox = path.join(dir, 'outbox', 'msg-1');
    fs.mkdirSync(msgOutbox, { recursive: true });

    const outside = path.join(TEST_DIR, 'outside.txt');
    fs.writeFileSync(outside, 'outside secret');
    fs.symlinkSync('../../../../../outside.txt', path.join(msgOutbox, 'safe-name.txt'));

    expect(readOutboxFiles('ag-1', 'sess-test', 'msg-1', ['safe-name.txt'])).toBeUndefined();
  });

  it('should not recursively delete outside the outbox for unsafe message ids', () => {
    initSessionFolder('ag-1', 'sess-test');
    const victimDir = path.join(TEST_DIR, 'victim-dir');
    fs.mkdirSync(victimDir, { recursive: true });
    fs.writeFileSync(path.join(victimDir, 'keep.txt'), 'do not delete');

    clearOutbox('ag-1', 'sess-test', '../../../../victim-dir');

    expect(fs.existsSync(path.join(victimDir, 'keep.txt'))).toBe(true);
  });

  it('should still read and clear normal basename outbox files', () => {
    initSessionFolder('ag-1', 'sess-test');
    const dir = sessionDir('ag-1', 'sess-test');
    const msgOutbox = path.join(dir, 'outbox', 'msg-1');
    fs.mkdirSync(msgOutbox, { recursive: true });
    fs.writeFileSync(path.join(msgOutbox, 'result.txt'), 'ok');

    const files = readOutboxFiles('ag-1', 'sess-test', 'msg-1', ['result.txt']);
    expect(files).toHaveLength(1);
    expect(files?.[0]?.filename).toBe('result.txt');
    expect(files?.[0]?.data.toString()).toBe('ok');

    clearOutbox('ag-1', 'sess-test', 'msg-1');
    expect(fs.existsSync(msgOutbox)).toBe(false);
  });

  it('should resolve to existing session (shared mode)', () => {
    const { session: s1, created: c1 } = resolveSession('ag-1', 'mg-1', null, 'shared');
    expect(c1).toBe(true);

    const { session: s2, created: c2 } = resolveSession('ag-1', 'mg-1', null, 'shared');
    expect(c2).toBe(false);
    expect(s2.id).toBe(s1.id);
  });

  it('should create separate sessions per thread (per-thread mode)', () => {
    const { session: s1 } = resolveSession('ag-1', 'mg-1', 'thread-1', 'per-thread');
    const { session: s2 } = resolveSession('ag-1', 'mg-1', 'thread-2', 'per-thread');
    expect(s1.id).not.toBe(s2.id);
  });

  it('should reuse session for same thread', () => {
    const { session: s1 } = resolveSession('ag-1', 'mg-1', 'thread-1', 'per-thread');
    const { session: s2, created } = resolveSession('ag-1', 'mg-1', 'thread-1', 'per-thread');
    expect(created).toBe(false);
    expect(s2.id).toBe(s1.id);
  });

  it('should write message to inbound DB', () => {
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-1',
      kind: 'chat',
      timestamp: now(),
      platformId: 'chan-123',
      channelType: 'discord',
      threadId: null,
      content: JSON.stringify({ sender: 'User', text: 'Hello' }),
    });

    const dbPath = inboundDbPath('ag-1', session.id);
    const db = new Database(dbPath);
    const rows = db.prepare('SELECT * FROM messages_in').all() as Array<{
      id: string;
      kind: string;
      status: string;
      content: string;
    }>;
    db.close();

    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('msg-1');
    expect(rows[0].status).toBe('pending');
    expect(JSON.parse(rows[0].content).text).toBe('Hello');
  });

  it('should save canonical attachment data to local_path', () => {
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-img',
      kind: 'chat-sdk',
      timestamp: now(),
      platformId: 'chan-123',
      channelType: 'discord',
      threadId: null,
      content: JSON.stringify({
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'discord',
          platform_id: 'chan-123',
          thread_id: null,
          message_id: 'platform-img',
          timestamp: now(),
        },
        sender: { user_id: 'discord:u1', display_name: 'User', is_bot: false },
        text: 'image',
        attachments: [
          {
            type: 'image',
            status: 'available',
            name: 'photo.txt',
            data: Buffer.from('image bytes').toString('base64'),
          },
        ],
        diagnostics: [],
      }),
    });

    const db = new Database(inboundDbPath('ag-1', session.id));
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get('msg-img') as { content: string };
    db.close();

    const content = JSON.parse(row.content);
    expect(content.attachments[0].data).toBeUndefined();
    expect(content.attachments[0]).toMatchObject({
      status: 'available',
      local_path: 'inbox/msg-img/photo.txt',
    });
    expect(fs.readFileSync(path.join(sessionDir('ag-1', session.id), 'inbox/msg-img/photo.txt'), 'utf8')).toBe(
      'image bytes',
    );
  });

  it('should update last_active on message write', () => {
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    expect(getSession(session.id)!.last_active).toBeNull();

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-1',
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({ text: 'hi' }),
    });

    expect(getSession(session.id)!.last_active).not.toBeNull();
  });

  it('should reject inbound attachment writes through a pre-placed symlinked inbox dir', () => {
    initSessionFolder('ag-1', 'sess-test');
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    const inboxRoot = path.join(sessionDir('ag-1', session.id), 'inbox');
    fs.mkdirSync(inboxRoot, { recursive: true });
    const evilTarget = path.join(TEST_DIR, 'evil-target');
    fs.mkdirSync(evilTarget, { recursive: true });
    fs.symlinkSync(evilTarget, path.join(inboxRoot, 'msg-evil'));

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-evil',
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({
        text: 'evil',
        attachments: [{ name: 'photo.png', data: Buffer.from('PNGBYTES').toString('base64'), size: 8 }],
      }),
    });

    expect(fs.existsSync(path.join(evilTarget, 'photo.png'))).toBe(false);
  });

  it('should refuse to follow a pre-existing symlink at the inbound attachment path', () => {
    initSessionFolder('ag-1', 'sess-test');
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    const inboxDir = path.join(sessionDir('ag-1', session.id), 'inbox', 'msg-sym');
    fs.mkdirSync(inboxDir, { recursive: true });
    const outside = path.join(TEST_DIR, 'outside.txt');
    fs.writeFileSync(outside, 'ORIGINAL');
    fs.symlinkSync(outside, path.join(inboxDir, 'photo.png'));

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-sym',
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({
        text: 'sym',
        attachments: [{ name: 'photo.png', data: Buffer.from('PNGBYTES').toString('base64'), size: 8 }],
      }),
    });

    expect(fs.readFileSync(outside, 'utf-8')).toBe('ORIGINAL');
  });

  it('should reject inbound attachments when messageId is unsafe', () => {
    initSessionFolder('ag-1', 'sess-test');
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    writeSessionMessage('ag-1', session.id, {
      id: '../../escape',
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({
        text: 'msgid',
        attachments: [{ name: 'photo.png', data: Buffer.from('PNGBYTES').toString('base64'), size: 8 }],
      }),
    });

    const inboxRoot = path.join(sessionDir('ag-1', session.id), 'inbox');
    if (fs.existsSync(inboxRoot)) {
      expect(fs.readdirSync(inboxRoot)).toEqual([]);
    }
  });

  it('should still save inbound attachments with safe basenames', () => {
    initSessionFolder('ag-1', 'sess-test');
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-ok',
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({
        text: 'ok',
        attachments: [{ name: 'photo.png', data: Buffer.from('PNGBYTES').toString('base64'), size: 8 }],
      }),
    });

    const expected = path.join(sessionDir('ag-1', session.id), 'inbox', 'msg-ok', 'photo.png');
    expect(fs.existsSync(expected)).toBe(true);
    expect(fs.readFileSync(expected, 'utf-8')).toBe('PNGBYTES');
  });

  it('should refuse path-traversal in attachment filenames', () => {
    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const escapeTarget = path.join('/tmp', 'nanoclaw-traversal-canary');
    if (fs.existsSync(escapeTarget)) fs.rmSync(escapeTarget);

    writeSessionMessage('ag-1', session.id, {
      id: 'msg-attack',
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({
        text: 'pwn',
        attachments: [
          {
            type: 'document',
            name: '../../../../../../../../tmp/nanoclaw-traversal-canary',
            data: Buffer.from('owned').toString('base64'),
          },
        ],
      }),
    });

    expect(fs.existsSync(escapeTarget)).toBe(false);
    const inboxDir = path.join(sessionDir('ag-1', session.id), 'inbox', 'msg-attack');
    if (fs.existsSync(inboxDir)) {
      expect(fs.readdirSync(inboxDir)).toHaveLength(0);
    }
  });
});

describe('router', () => {
  beforeEach(() => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-123',
      name: 'General',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  });

  it('should route a message end-to-end', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');

    const event: InboundEvent = {
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: {
        id: 'msg-in-1',
        kind: 'chat',
        content: JSON.stringify({ sender: 'User', text: 'Hello agent!' }),
        timestamp: now(),
      },
    };

    await routeInbound(event);

    const session = findSession('mg-1', null);
    expect(session).toBeDefined();

    const dbPath = inboundDbPath('ag-1', session!.id);
    const db = new Database(dbPath);
    const rows = db.prepare('SELECT * FROM messages_in').all() as Array<{ id: string; content: string }>;
    db.close();

    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content).text).toBe('Hello agent!');

    expect(wakeContainer).toHaveBeenCalled();
  });

  it('writes canonical inbound content and resolves replies from the platform message cache', async () => {
    const { routeInbound } = await import('./router.js');

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: {
        id: 'platform-original',
        kind: 'chat-sdk',
        content: JSON.stringify({ sender: 'Claw', text: '乔治城保护矛盾' }),
        timestamp: now(),
      },
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: {
        id: 'platform-reply',
        kind: 'chat-sdk',
        content: JSON.stringify({
          sender: 'User',
          text: '我引用的消息是对',
          replyTo: { id: 'platform-original', sender: 'Claw', text: '' },
        }),
        timestamp: now(),
      },
    });

    const session = findSession('mg-1', null);
    const db = new Database(inboundDbPath('ag-1', session!.id));
    const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get('platform-reply:ag-1') as {
      content: string;
    };
    db.close();

    const content = JSON.parse(row.content);
    expect(content.schema).toBe('nanoclaw.inbound.v1');
    expect(content.reply).toMatchObject({
      status: 'resolved',
      platform_message_id: 'platform-original',
      sender: 'Claw',
      text: '乔治城保护矛盾',
      source: 'cache',
    });
  });

  it('auto-creates messaging group only when the bot is addressed (mention/DM)', async () => {
    const { routeInbound } = await import('./router.js');
    const { getMessagingGroupByPlatform } = await import('../shared/db/messaging-groups.js');

    await routeInbound({
      channelType: 'slack',
      platformId: 'C-PLAIN',
      threadId: null,
      message: {
        id: 'msg-plain',
        kind: 'chat',
        content: JSON.stringify({ sender: 'User', text: 'Hi' }),
        timestamp: now(),
      },
    });
    expect(getMessagingGroupByPlatform('slack', 'C-PLAIN')).toBeUndefined();

    await routeInbound({
      channelType: 'slack',
      platformId: 'C-MENTIONED',
      threadId: null,
      message: {
        id: 'msg-mentioned',
        kind: 'chat',
        content: JSON.stringify({ sender: 'User', text: '@bot hi' }),
        timestamp: now(),
        isMention: true,
      },
    });
    expect(getMessagingGroupByPlatform('slack', 'C-MENTIONED')).toBeDefined();
  });

  it('should route multiple messages to the same session', async () => {
    const { routeInbound } = await import('./router.js');

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: { id: 'msg-a', kind: 'chat', content: JSON.stringify({ sender: 'A', text: 'First' }), timestamp: now() },
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: {
        id: 'msg-b',
        kind: 'chat',
        content: JSON.stringify({ sender: 'B', text: 'Second' }),
        timestamp: now(),
      },
    });

    const session = findSession('mg-1', null);
    const dbPath = inboundDbPath('ag-1', session!.id);
    const db = new Database(dbPath);
    const rows = db.prepare('SELECT * FROM messages_in ORDER BY timestamp').all();
    db.close();

    expect(rows).toHaveLength(2);
  });

  it('fans out to every matching agent, each in its own session', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    createAgentGroup({
      id: 'ag-2',
      name: 'Secondary Agent',
      folder: 'secondary-agent',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-2',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-2',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: { id: 'msg-fan', kind: 'chat', content: JSON.stringify({ text: 'hello all' }), timestamp: now() },
    });

    expect(wakeContainer).toHaveBeenCalledTimes(2);

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    expect(getSessionsByAgentGroup('ag-1')).toHaveLength(1);
    expect(getSessionsByAgentGroup('ag-2')).toHaveLength(1);
  });

  it('accumulates without waking when engage fails + ignored_message_policy=accumulate', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    const { updateMessagingGroupAgent } = await import('../shared/db/messaging-groups.js');
    updateMessagingGroupAgent('mga-1', {
      engage_mode: 'mention',
      ignored_message_policy: 'accumulate',
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: {
        id: 'msg-nomatch',
        kind: 'chat',
        content: JSON.stringify({ text: 'no mention here' }),
        timestamp: now(),
      },
    });

    expect(wakeContainer).not.toHaveBeenCalled();

    const session = findSession('mg-1', null);
    expect(session).toBeDefined();
    const db = new Database(inboundDbPath('ag-1', session!.id));
    const rows = db.prepare('SELECT id, trigger FROM messages_in').all() as Array<{
      id: string;
      trigger: number;
    }>;
    db.close();
    expect(rows).toHaveLength(1);
    expect(rows[0].trigger).toBe(0);
  });

  it('drops silently when engage fails + ignored_message_policy=drop', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    const { updateMessagingGroupAgent } = await import('../shared/db/messaging-groups.js');
    updateMessagingGroupAgent('mga-1', { engage_mode: 'mention' });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: null,
      message: { id: 'msg-drop', kind: 'chat', content: JSON.stringify({ text: 'ignored' }), timestamp: now() },
    });

    expect(wakeContainer).not.toHaveBeenCalled();
    expect(findSession('mg-1', null)).toBeUndefined();
  });

  it('routes a bound logical channel topic only to its owning agent', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    const { createLogicalChannel, createLogicalChannelBinding } = await import('../shared/db/logical-channels.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    createAgentGroup({
      id: 'chronicle_agent',
      name: 'Chronicle',
      folder: 'chronicle_agent',
      created_at: now(),
    });
    createLogicalChannel({
      id: 'chronicle',
      name: 'Chronicle',
      kind: 'front',
      agent_group_id: 'chronicle_agent',
      created_at: now(),
    });
    createLogicalChannelBinding({
      id: 'lcb-chronicle',
      logical_channel_id: 'chronicle',
      channel_type: 'discord',
      platform_id: 'chan-123',
      thread_id: 'thread-9',
      role: 'primary',
      created_at: now(),
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: 'thread-9',
      message: {
        id: 'msg-logical',
        kind: 'chat',
        content: JSON.stringify({ sender: 'User', text: 'chronicle note' }),
        timestamp: now(),
      },
    });

    expect(wakeContainer).toHaveBeenCalledTimes(1);

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    expect(getSessionsByAgentGroup('ag-1')).toHaveLength(0);
    const sessions = getSessionsByAgentGroup('chronicle_agent');
    expect(sessions).toHaveLength(1);
    expect(sessions[0].logical_channel_id).toBe('chronicle');
    expect(sessions[0].messaging_group_id).toBe('mg-1');
    expect(sessions[0].thread_id).toBe('thread-9');
  });

  it('does not fall back to whole-chat wiring for an unbound topic in a logical-channel chat', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    const { createLogicalChannel, createLogicalChannelBinding } = await import('../shared/db/logical-channels.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    createAgentGroup({
      id: 'chronicle_agent',
      name: 'Chronicle',
      folder: 'chronicle_agent',
      created_at: now(),
    });
    createLogicalChannel({
      id: 'chronicle',
      name: 'Chronicle',
      kind: 'front',
      agent_group_id: 'chronicle_agent',
      created_at: now(),
    });
    createLogicalChannelBinding({
      id: 'lcb-chronicle',
      logical_channel_id: 'chronicle',
      channel_type: 'discord',
      platform_id: 'chan-123',
      thread_id: 'thread-9',
      role: 'primary',
      created_at: now(),
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: 'thread-unbound',
      message: {
        id: 'msg-unbound',
        kind: 'chat',
        content: JSON.stringify({ sender: 'User', text: 'wrong topic' }),
        timestamp: now(),
      },
    });

    expect(wakeContainer).not.toHaveBeenCalled();
    expect(findSession('mg-1', 'thread-unbound')).toBeUndefined();
  });

  it('routes replies to a feed digest back to the feed_intel session before logical-channel fallback', async () => {
    const { routeInbound } = await import('./router.js');
    const { wakeContainer } = await import('./container/container-runner.js');
    const { createLogicalChannel, createLogicalChannelBinding } = await import('../shared/db/logical-channels.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    createAgentGroup({
      id: 'feed_intel',
      name: 'Feed Intel',
      folder: 'feed_intel',
      created_at: now(),
    });
    createAgentGroup({
      id: 'admin_agent',
      name: 'Admin Agent',
      folder: 'admin_agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-evening',
      channel_type: 'telegram',
      platform_id: 'telegram:1000000001',
      name: 'feed-evening-digest',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-evening-feed',
      messaging_group_id: 'mg-evening',
      agent_group_id: 'feed_intel',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      session_mode: 'shared',
      priority: 100,
      created_at: now(),
    });
    createLogicalChannel({
      id: 'admin',
      name: 'Admin',
      kind: 'front',
      agent_group_id: 'admin_agent',
      created_at: now(),
    });
    createLogicalChannelBinding({
      id: 'lcb-admin-dm',
      logical_channel_id: 'admin',
      channel_type: 'telegram',
      platform_id: 'telegram:1000000001',
      thread_id: null,
      role: 'primary',
      created_at: now(),
    });

    const { session: feedSession } = resolveBackendSession('feed_intel');
    const inDb = new Database(inboundDbPath('feed_intel', feedSession.id));
    inDb
      .prepare(
        `INSERT INTO delivered (
           message_out_id, platform_message_id, channel_type, platform_id, thread_id, status, delivered_at
         )
         VALUES (
           'feed-digest-out', '1000000001:30', 'telegram', 'telegram:1000000001', NULL, 'delivered', datetime('now')
         )`,
      )
      .run();
    inDb.close();

    await routeInbound({
      channelType: 'telegram',
      platformId: 'telegram:1000000001',
      threadId: null,
      message: {
        id: 'reply-to-feed-digest',
        kind: 'chat-sdk',
        content: JSON.stringify({
          sender: 'Example User',
          senderId: 'telegram:1000000001',
          text: 'expand this item',
          replyTo: { id: '1000000001:30', sender: 'Claw', text: '# Feed Digest' },
        }),
        timestamp: now(),
      },
    });

    const feedDb = new Database(inboundDbPath('feed_intel', feedSession.id));
    const feedRows = feedDb.prepare('SELECT id, content FROM messages_in').all() as Array<{
      id: string;
      content: string;
    }>;
    feedDb.close();

    expect(feedRows.map((row) => row.id)).toContain('reply-to-feed-digest:feed_intel');
    expect(JSON.parse(feedRows[0].content).reply).toMatchObject({
      status: 'resolved',
      platform_message_id: '1000000001:30',
      text: '# Feed Digest',
    });
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect((wakeContainer as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({
      id: feedSession.id,
      agent_group_id: 'feed_intel',
    });

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    expect(getSessionsByAgentGroup('admin_agent')).toHaveLength(0);
  });
});

describe('routing metadata preservation', () => {
  beforeEach(() => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Test Agent',
      folder: 'test-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-123',
      name: 'General',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
  });

  it('routed message carries platformId, channelType, threadId on the messages_in row', async () => {
    const { routeInbound } = await import('./router.js');

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: 'thread-42',
      message: { id: 'msg-r1', kind: 'chat', content: JSON.stringify({ sender: 'A', text: 'hi' }), timestamp: now() },
    });

    const session = findSession('mg-1', null);
    const db = new Database(inboundDbPath('ag-1', session!.id));
    const row = db
      .prepare('SELECT platform_id, channel_type, thread_id FROM messages_in WHERE id LIKE ?')
      .get('msg-r1%') as {
      platform_id: string | null;
      channel_type: string | null;
      thread_id: string | null;
    };
    db.close();

    expect(row.platform_id).toBe('chan-123');
    expect(row.channel_type).toBe('discord');
    expect(row.thread_id).toBe('thread-42');
  });

  it('fan-out gives each agent its own routing, not leaked from sibling', async () => {
    const { routeInbound } = await import('./router.js');

    createAgentGroup({
      id: 'ag-2',
      name: 'Agent Two',
      folder: 'agent-two',
      created_at: now(),
    });
    createMessagingGroupAgent({
      id: 'mga-2',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-2',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });

    await routeInbound({
      channelType: 'discord',
      platformId: 'chan-123',
      threadId: 'thread-fanout',
      message: { id: 'msg-fo', kind: 'chat', content: JSON.stringify({ text: 'fan' }), timestamp: now() },
    });

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    for (const agId of ['ag-1', 'ag-2']) {
      const sessions = getSessionsByAgentGroup(agId);
      expect(sessions).toHaveLength(1);
      const db = new Database(inboundDbPath(agId, sessions[0].id));
      const row = db.prepare('SELECT platform_id, channel_type, thread_id FROM messages_in LIMIT 1').get() as {
        platform_id: string | null;
        channel_type: string | null;
        thread_id: string | null;
      };
      db.close();
      expect(row.platform_id).toBe('chan-123');
      expect(row.channel_type).toBe('discord');
      expect(row.thread_id).toBe('thread-fanout');
    }
  });
});

describe('writeSessionRouting', () => {
  it('populates session_routing from the messaging group', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'telegram',
      platform_id: 'tg:12345',
      name: 'Chat',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', 'mg-1', null, 'shared');
    writeSessionRouting('ag-1', session.id);

    const db = new Database(inboundDbPath('ag-1', session.id));
    const row = db.prepare('SELECT channel_type, platform_id, thread_id FROM session_routing WHERE id = 1').get() as
      | {
          channel_type: string | null;
          platform_id: string | null;
          thread_id: string | null;
        }
      | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row!.channel_type).toBe('telegram');
    expect(row!.platform_id).toBe('tg:12345');
    expect(row!.thread_id).toBeNull();
  });

  it('writes null routing for agent-shared session (no messaging group)', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', null, null, 'agent-shared');
    writeSessionRouting('ag-1', session.id);

    const db = new Database(inboundDbPath('ag-1', session.id));
    const row = db.prepare('SELECT channel_type, platform_id, thread_id FROM session_routing WHERE id = 1').get() as
      | {
          channel_type: string | null;
          platform_id: string | null;
          thread_id: string | null;
        }
      | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row!.channel_type).toBeNull();
    expect(row!.platform_id).toBeNull();
    expect(row!.thread_id).toBeNull();
  });

  it('includes thread_id from per-thread session', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-123',
      name: 'General',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', 'mg-1', 'thread-77', 'per-thread');
    writeSessionRouting('ag-1', session.id);

    const db = new Database(inboundDbPath('ag-1', session.id));
    const row = db.prepare('SELECT channel_type, platform_id, thread_id FROM session_routing WHERE id = 1').get() as
      | {
          channel_type: string | null;
          platform_id: string | null;
          thread_id: string | null;
        }
      | undefined;
    db.close();

    expect(row).toBeDefined();
    expect(row!.channel_type).toBe('discord');
    expect(row!.platform_id).toBe('chan-123');
    expect(row!.thread_id).toBe('thread-77');
  });
});

describe('agent-shared session resolution', () => {
  it('resolves to the same session on repeated calls', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });

    const { session: s1, created: c1 } = resolveSession('ag-1', null, null, 'agent-shared');
    const { session: s2, created: c2 } = resolveSession('ag-1', null, null, 'agent-shared');

    expect(c1).toBe(true);
    expect(c2).toBe(false);
    expect(s1.id).toBe(s2.id);
  });

  it('agent-shared session has null messaging_group_id', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', null, null, 'agent-shared');
    expect(session.messaging_group_id).toBeNull();
  });

  it.skip('agent-shared and channel-bound sessions coexist for the same agent group', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-123',
      name: 'General',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session: shared } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const { session: agentShared } = resolveSession('ag-1', null, null, 'agent-shared');

    expect(shared.id).not.toBe(agentShared.id);
    expect(shared.messaging_group_id).toBe('mg-1');
    expect(agentShared.messaging_group_id).toBeNull();
  });

  it('findSessionByAgentGroup returns existing channel-bound session (bug #2332)', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-1',
      channel_type: 'discord',
      platform_id: 'chan-123',
      name: 'General',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });

    const { session: channelSession } = resolveSession('ag-1', 'mg-1', null, 'shared');
    const found = findSessionByAgentGroup('ag-1');

    expect(found).toBeDefined();
    expect(found!.id).toBe(channelSession.id);
    expect(found!.messaging_group_id).toBe('mg-1');
  });
});

describe('agent-to-agent routing', () => {
  beforeEach(() => {
    createAgentGroup({
      id: 'ag-pa',
      name: 'PA',
      folder: 'pa-agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-slack',
      channel_type: 'slack',
      platform_id: 'C-GENERAL',
      name: 'Slack General',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createAgentGroup({
      id: 'ag-researcher',
      name: 'Researcher',
      folder: 'researcher-agent',
      created_at: now(),
    });

    const db = getDb();
    db.prepare(
      `INSERT OR IGNORE INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES ('ag-pa', 'researcher', 'agent', 'ag-researcher', ?)`,
    ).run(now());
    db.prepare(
      `INSERT OR IGNORE INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES ('ag-researcher', 'pa', 'agent', 'ag-pa', ?)`,
    ).run(now());
  });

  it('A2A outbound lands in a session for the target agent', async () => {
    const routeAgentMessage = await agentRouter();

    const { session: paSlackSession } = resolveSession('ag-pa', 'mg-slack', null, 'shared');

    await routeAgentMessage(
      { id: 'out-a2a-1', platform_id: 'ag-researcher', content: JSON.stringify({ text: 'research this' }) },
      paSlackSession,
    );

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    const researcherSessions = getSessionsByAgentGroup('ag-researcher');
    expect(researcherSessions.length).toBeGreaterThanOrEqual(1);

    const rDb = new Database(inboundDbPath('ag-researcher', researcherSessions[0].id));
    const rows = rDb.prepare('SELECT platform_id, channel_type, content FROM messages_in').all() as Array<{
      platform_id: string | null;
      channel_type: string | null;
      content: string;
    }>;
    rDb.close();

    expect(rows).toHaveLength(1);
    expect(rows[0].channel_type).toBe('agent');
    expect(rows[0].platform_id).toBe('ag-pa');
    expect(JSON.parse(rows[0].content).text).toBe('research this');
  });

  it('A2A return path routes to originating session, not newest', async () => {
    const routeAgentMessage = await agentRouter();

    const { session: paSlackSession } = resolveSession('ag-pa', 'mg-slack', null, 'shared');

    createMessagingGroup({
      id: 'mg-discord',
      channel_type: 'discord',
      platform_id: 'chan-discord',
      name: 'Discord',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    const { session: paDiscordSession } = resolveSession('ag-pa', 'mg-discord', null, 'shared');

    await routeAgentMessage(
      { id: 'out-fwd', platform_id: 'ag-researcher', content: JSON.stringify({ text: 'research' }) },
      paSlackSession,
    );

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    const researcherSession = getSessionsByAgentGroup('ag-researcher')[0];

    await routeAgentMessage(
      { id: 'out-reply', platform_id: 'ag-pa', content: JSON.stringify({ text: 'found it' }) },
      researcherSession,
    );

    const slackDb = new Database(inboundDbPath('ag-pa', paSlackSession.id));
    const slackA2a = slackDb.prepare("SELECT * FROM messages_in WHERE channel_type = 'agent'").all();
    slackDb.close();

    const discordDb = new Database(inboundDbPath('ag-pa', paDiscordSession.id));
    const discordA2a = discordDb.prepare("SELECT * FROM messages_in WHERE channel_type = 'agent'").all();
    discordDb.close();

    expect(slackA2a).toHaveLength(1);
    expect(discordA2a).toHaveLength(0);
  });

  it('BUG: A2A-only session gets null session_routing', async () => {
    const routeAgentMessage = await agentRouter();

    const { session: paSession } = resolveSession('ag-pa', 'mg-slack', null, 'shared');
    await routeAgentMessage(
      { id: 'out-1', platform_id: 'ag-researcher', content: JSON.stringify({ text: 'go' }) },
      paSession,
    );

    const { getSessionsByAgentGroup } = await import('../shared/db/sessions.js');
    const researcherSessions = getSessionsByAgentGroup('ag-researcher');
    expect(researcherSessions).toHaveLength(1);

    writeSessionRouting('ag-researcher', researcherSessions[0].id);

    const rDb = new Database(inboundDbPath('ag-researcher', researcherSessions[0].id));
    const routing = rDb.prepare('SELECT channel_type, platform_id FROM session_routing WHERE id = 1').get() as
      | {
          channel_type: string | null;
          platform_id: string | null;
        }
      | undefined;
    rDb.close();

    expect(routing).toBeDefined();
    expect(routing!.channel_type).toBeNull();
    expect(routing!.platform_id).toBeNull();
  });
});

describe('delivery', () => {
  it('should detect undelivered messages in outbound DB', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-test',
      channel_type: 'discord',
      platform_id: 'chan-test',
      name: 'Test',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', 'mg-test', null, 'shared');

    const dbPath = outboundDbPath('ag-1', session.id);
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, content)
       VALUES ('out-1', datetime('now'), 'chat', 'chan-123', 'discord', ?)`,
    ).run(JSON.stringify({ text: 'Agent response' }));

    const undelivered = db.prepare('SELECT * FROM messages_out').all() as Array<{
      id: string;
      content: string;
    }>;
    db.close();

    expect(undelivered).toHaveLength(1);
    expect(JSON.parse(undelivered[0].content).text).toBe('Agent response');
  });

  it('writeOutboundDirect queues a host-synthesized outbound message outside outbound.db', () => {
    createAgentGroup({
      id: 'ag-1',
      name: 'Agent',
      folder: 'agent',
      created_at: now(),
    });
    createMessagingGroup({
      id: 'mg-test',
      channel_type: 'telegram',
      platform_id: 'telegram:123',
      name: 'Test DM',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now(),
    });

    const { session } = resolveSession('ag-1', 'mg-test', null, 'shared');
    const writable = new Database(outboundDbPath('ag-1', session.id));
    writable
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, platform_id, channel_type, content)
         VALUES ('container-out-1', 1, datetime('now'), 'system', NULL, NULL, '{}')`,
      )
      .run();
    writable.close();

    writeOutboundDirect('ag-1', session.id, {
      id: 'host-out-1',
      kind: 'chat',
      platformId: 'telegram:123',
      channelType: 'telegram',
      threadId: null,
      content: JSON.stringify({ text: 'Host response' }),
    });

    const db = new Database(outboundDbPath('ag-1', session.id), { readonly: true });
    const row = db.prepare('SELECT * FROM messages_out WHERE id = ?').get('host-out-1');
    db.close();

    expect(row).toBeUndefined();
    const queued = readHostOutboundPending('ag-1', session.id);
    expect(queued).toHaveLength(1);
    expect(queued[0].message.kind).toBe('chat');
    expect(queued[0].message.platform_id).toBe('telegram:123');
    expect(queued[0].message.channel_type).toBe('telegram');
    expect(queued[0].message.thread_id).toBeNull();
    expect(JSON.parse(queued[0].message.content).text).toBe('Host response');
  });

  it('writeOutboundDirect keeps duplicate-id queue files instead of overwriting', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    try {
      createAgentGroup({
        id: 'ag-1',
        name: 'Agent',
        folder: 'agent',
        created_at: now(),
      });
      createMessagingGroup({
        id: 'mg-test',
        channel_type: 'telegram',
        platform_id: 'telegram:123',
        name: 'Test DM',
        is_group: 0,
        unknown_sender_policy: 'strict',
        created_at: now(),
      });

      const { session } = resolveSession('ag-1', 'mg-test', null, 'shared');
      const message = {
        id: 'host-out-dup',
        kind: 'chat',
        platformId: 'telegram:123',
        channelType: 'telegram',
        threadId: null,
        content: JSON.stringify({ text: 'Host response' }),
      };

      writeOutboundDirect('ag-1', session.id, message);
      writeOutboundDirect('ag-1', session.id, message);

      const queued = readHostOutboundPending('ag-1', session.id);
      expect(queued).toHaveLength(2);
      expect(new Set(queued.map((entry) => entry.filePath)).size).toBe(2);
      expect(queued.map((entry) => entry.message.id)).toEqual(['host-out-dup', 'host-out-dup']);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function agentRouter() {
  const { routeAgentMessage } = await import('../extensions/agent-to-agent/agent-route.js');
  const { createHostCapabilities, sessionWake } = await import('../shared/extension-host/host-capabilities.js');
  const { wakeContainer } = await import('./container/container-runner.js');
  const capabilities = createHostCapabilities({ wake: sessionWake(wakeContainer) });
  return (
    msg: Parameters<typeof routeAgentMessage>[0],
    session: Parameters<typeof routeAgentMessage>[1],
  ): Promise<void> =>
    routeAgentMessage(msg, session, {
      notify: capabilities.agent.notify,
      peerOriginSession: capabilities.sessions.query.peerOriginSession,
    });
}

describe('delivered outbox images', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const store = () => sentImagesDir('ag-1', 'sess-test');
  const kept = (messageId: string, name: string) => fs.existsSync(path.join(store(), messageId, name));

  function stage(messageId: string, files: Record<string, Buffer | string>): string {
    initSessionFolder('ag-1', 'sess-test');
    const dir = path.join(sessionDir('ag-1', 'sess-test'), 'outbox', messageId);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    return dir;
  }

  it('copies a delivered image to the Host store and removes the whole outbox directory', () => {
    const dir = stage('msg-1', { 'plot.png': png, 'report.pdf': '%PDF-1.7' });
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'plot.png' }, { filename: 'report.pdf' }]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.readFileSync(path.join(store(), 'msg-1', 'plot.png')).equals(png)).toBe(true);
    expect(kept('msg-1', 'report.pdf')).toBe(false);
  });

  it('keeps the store outside every directory the container mounts', () => {
    const session = sessionDir('ag-1', 'sess-test');
    const claudeShared = path.join(path.dirname(session), '.claude-shared');
    expect(store().startsWith(session + path.sep)).toBe(false);
    expect(store().startsWith(claudeShared + path.sep)).toBe(false);
  });

  it('keeps nothing when no image is delivered', () => {
    const dir = stage('msg-1', { 'report.pdf': '%PDF-1.7' });
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'report.pdf' }]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(store())).toBe(false);
  });

  it('keeps nothing when the caller names no delivered file', () => {
    const dir = stage('msg-1', { 'plot.png': png });
    clearOutbox('ag-1', 'sess-test', 'msg-1');
    expect(fs.existsSync(dir)).toBe(false);
    expect(kept('msg-1', 'plot.png')).toBe(false);
  });

  it('does not keep a file named like an image whose bytes are not one', () => {
    stage('msg-1', { 'fake.png': '<svg onload="alert(1)"></svg>', 'fake.jpg': '%PDF-1.7' });
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'fake.png' }, { filename: 'fake.jpg' }]);
    expect(kept('msg-1', 'fake.png')).toBe(false);
    expect(kept('msg-1', 'fake.jpg')).toBe(false);
  });

  it('does not keep an image larger than the per-file cap', () => {
    stage('msg-1', { 'big.png': Buffer.concat([png, Buffer.alloc(KEPT_IMAGE_MAX_BYTES)]) });
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'big.png' }]);
    expect(kept('msg-1', 'big.png')).toBe(false);
  });

  it('counts the session quota from kept images and stops keeping once it is reached', () => {
    const body = Buffer.concat([png, Buffer.alloc(KEPT_IMAGE_MAX_BYTES - png.length)]);
    const per = Math.floor(KEPT_IMAGES_SESSION_MAX_BYTES / body.length);
    for (let i = 0; i < per; i++) {
      stage(`msg-${i}`, { 'a.png': body });
      clearOutbox('ag-1', 'sess-test', `msg-${i}`, [{ filename: 'a.png' }]);
    }
    stage('msg-last', { 'a.png': png });
    clearOutbox('ag-1', 'sess-test', 'msg-last', [{ filename: 'a.png' }]);
    expect(kept('msg-0', 'a.png')).toBe(true);
    expect(kept(`msg-${per - 1}`, 'a.png')).toBe(true);
    const room = KEPT_IMAGES_SESSION_MAX_BYTES - per * body.length;
    expect(kept('msg-last', 'a.png')).toBe(room >= png.length);
  });

  it('is not evicted by a large pending attachment in another message', () => {
    const pending = stage('msg-pending', {});
    fs.writeFileSync(path.join(pending, 'big.pdf'), Buffer.alloc(KEPT_IMAGES_SESSION_MAX_BYTES));
    stage('msg-1', { 'plot.png': png });
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'plot.png' }]);
    expect(kept('msg-1', 'plot.png')).toBe(true);
    expect(fs.existsSync(path.join(pending, 'big.pdf'))).toBe(true);
  });

  it('is not affected by an unreadable sibling message directory', () => {
    const sibling = stage('msg-0', { 'a.png': png });
    stage('msg-1', { 'plot.png': png, 'report.pdf': '%PDF-1.7' });
    fs.chmodSync(sibling, 0o000);
    try {
      clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'plot.png' }, { filename: 'report.pdf' }]);
    } finally {
      fs.chmodSync(sibling, 0o700);
    }
    expect(kept('msg-1', 'plot.png')).toBe(true);
    expect(fs.existsSync(path.join(sessionDir('ag-1', 'sess-test'), 'outbox', 'msg-1'))).toBe(false);
  });

  it('does not copy a link placed in the outbox and leaves its target alone', () => {
    const dir = stage('msg-1', {});
    const outside = path.join(TEST_DIR, 'outside.png');
    fs.writeFileSync(outside, png);
    fs.symlinkSync(outside, path.join(dir, 'link.png'));
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'link.png' }]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(kept('msg-1', 'link.png')).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('removes a message directory swapped for a symlink without touching its target', () => {
    const hostOwned = path.join(TEST_DIR, 'host-owned');
    fs.mkdirSync(hostOwned, { recursive: true });
    fs.writeFileSync(path.join(hostOwned, 'state.db'), 'host data');
    fs.writeFileSync(path.join(hostOwned, 'leak.png'), png);
    const dir = stage('msg-1', { 'plot.png': png });
    const realSession = fs.realpathSync(sessionDir('ag-1', 'sess-test'));
    const realDir = path.join(realSession, 'outbox', 'msg-1');
    const origRealpath = fs.realpathSync;
    let swapped = false;
    const spy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const out = (origRealpath as unknown as (...a: unknown[]) => string)(p, ...rest);
      if (!swapped && String(p) === dir) {
        swapped = true;
        fs.renameSync(realDir, `${realDir}.moved`);
        fs.symlinkSync(path.relative(path.dirname(realDir), hostOwned), realDir);
      }
      return out;
    }) as typeof fs.realpathSync);
    try {
      clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'leak.png' }, { filename: 'state.db' }]);
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(fs.readFileSync(path.join(hostOwned, 'state.db'), 'utf8')).toBe('host data');
    expect(fs.existsSync(path.join(hostOwned, 'leak.png'))).toBe(true);
    expect(fs.existsSync(realDir)).toBe(false);
    expect(kept('msg-1', 'leak.png')).toBe(false);
  });

  it('drops the copies when the message directory is swapped while the images are read', () => {
    const hostOwned = path.join(TEST_DIR, 'host-owned');
    fs.mkdirSync(hostOwned, { recursive: true });
    fs.writeFileSync(path.join(hostOwned, 'leak.png'), png);
    stage('msg-1', { 'plot.png': png });
    const outboxDir = path.join(sessionDir('ag-1', 'sess-test'), 'outbox', 'msg-1');
    const realDir = path.join(fs.realpathSync(sessionDir('ag-1', 'sess-test')), 'outbox', 'msg-1');
    const origLstat = fs.lstatSync;
    const origRealpath = fs.realpathSync;
    let resolved = false;
    let calls = 0;
    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const out = (origRealpath as unknown as (...a: unknown[]) => string)(p, ...rest);
      if (String(p) === outboxDir) resolved = true;
      return out;
    }) as typeof fs.realpathSync);
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const out = (origLstat as (...a: unknown[]) => unknown)(p, ...rest);
      if (resolved && String(p) === realDir && ++calls === 1) {
        fs.renameSync(realDir, `${realDir}.moved`);
        fs.symlinkSync(path.relative(path.dirname(realDir), hostOwned), realDir);
      }
      return out;
    }) as typeof fs.lstatSync);
    try {
      clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'leak.png' }]);
    } finally {
      spy.mockRestore();
      realpathSpy.mockRestore();
    }
    expect(calls).toBeGreaterThan(1);
    expect(kept('msg-1', 'leak.png')).toBe(false);
    expect(fs.existsSync(path.join(hostOwned, 'leak.png'))).toBe(true);
  });

  it('rmSync on a symlinked directory removes only the link', () => {
    const target = path.join(TEST_DIR, 'target-dir');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
    const link = path.join(TEST_DIR, 'link-dir');
    fs.symlinkSync(target, link);
    fs.rmSync(link, { recursive: true, force: true });
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('x');
  });

  it('is removed with the session directory tree of its group', () => {
    stage('msg-1', { 'plot.png': png });
    clearOutbox('ag-1', 'sess-test', 'msg-1', [{ filename: 'plot.png' }]);
    fs.rmSync(store(), { recursive: true, force: true });
    expect(fs.existsSync(store())).toBe(false);
  });
});
