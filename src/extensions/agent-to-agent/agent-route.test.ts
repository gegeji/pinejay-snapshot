import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import {
  forwardAttachedFiles,
  isSafeAttachmentName,
  routeAgentMessage as routeWithCapabilities,
  type RoutableAgentMessage,
  type RouteSourceSession,
} from './agent-route.js';
import { createDestination } from '../../core/destinations/agent-destinations.js';
import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../../shared/db/index.js';
import { updateSession } from '../../shared/db/sessions.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { log } from '../../shared/log.js';
import {
  initSessionFolder,
  inboundDbPath,
  resolveAuditorRunSession,
  resolveBackendSession,
  resolveSession,
  sessionDir,
  writeSessionMessage,
} from '../../core/session/session-manager.js';
import type { Session } from '../../shared/types.js';
import { wakeContainer } from '../../core/container/container-runner.js';
import { createHostCapabilities, sessionWake } from '../../shared/extension-host/host-capabilities.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

vi.mock('../../core/container/container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual('../../shared/config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-a2a-route' };
});

const TEST_DIR = '/tmp/nanoclaw-test-a2a-route';

const capabilities = createHostCapabilities({ wake: sessionWake(wakeContainer) });

function routeAgentMessage(msg: RoutableAgentMessage, session: RouteSourceSession): Promise<void> {
  return routeWithCapabilities(msg, session, {
    notify: capabilities.agent.notify,
    peerOriginSession: capabilities.sessions.query.peerOriginSession,
  });
}

function now(): string {
  return new Date().toISOString();
}

function readInbound(agentGroupId: string, sessionId: string) {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db
    .prepare('SELECT id, platform_id, channel_type, content, source_session_id FROM messages_in ORDER BY seq')
    .all() as Array<{
    id: string;
    platform_id: string | null;
    channel_type: string | null;
    content: string;
    source_session_id: string | null;
  }>;
  db.close();
  return rows;
}

describe('isSafeAttachmentName', () => {
  it('accepts plain filenames', () => {
    expect(isSafeAttachmentName('baby-duck.png')).toBe(true);
    expect(isSafeAttachmentName('file with spaces.pdf')).toBe(true);
    expect(isSafeAttachmentName('report.v2.docx')).toBe(true);
    expect(isSafeAttachmentName('.hidden')).toBe(true);
  });

  it('rejects empty / sentinel values', () => {
    expect(isSafeAttachmentName('')).toBe(false);
    expect(isSafeAttachmentName('.')).toBe(false);
    expect(isSafeAttachmentName('..')).toBe(false);
  });

  it('rejects path separators', () => {
    expect(isSafeAttachmentName('../evil.png')).toBe(false);
    expect(isSafeAttachmentName('/etc/passwd')).toBe(false);
    expect(isSafeAttachmentName('nested/file.txt')).toBe(false);
    expect(isSafeAttachmentName('windows\\path.exe')).toBe(false);
  });

  it('rejects NUL bytes', () => {
    expect(isSafeAttachmentName('clean\0.png')).toBe(false);
  });

  it('rejects anything path.basename would strip', () => {
    expect(isSafeAttachmentName('a/b')).toBe(false);
    expect(isSafeAttachmentName('./thing')).toBe(false);
  });

  it('rejects non-string input', () => {
    expect(isSafeAttachmentName(null as unknown as string)).toBe(false);
    expect(isSafeAttachmentName(undefined as unknown as string)).toBe(false);
  });
});

describe('routeAgentMessage return-path', () => {
  const A = 'ag-A';
  const B = 'ag-B';
  let S1: Session;
  let S2: Session;
  let SB: Session;

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    createAgentGroup({ id: A, name: 'A', folder: 'a', created_at: now() });
    createAgentGroup({ id: B, name: 'B', folder: 'b', created_at: now() });

    S1 = {
      id: 'sess-A-old',
      agent_group_id: A,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-01-01T00:00:00.000Z',
    };
    S2 = {
      id: 'sess-A-new',
      agent_group_id: A,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-02-01T00:00:00.000Z',
    };
    SB = {
      id: 'sess-B',
      agent_group_id: B,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-01-15T00:00:00.000Z',
    };
    const rawDb = getDb();
    rawDb.pragma('foreign_keys = OFF');
    rawDb.exec('DROP INDEX IF EXISTS idx_sessions_unique_active');
    for (const s of [S1, S2, SB]) {
      rawDb
        .prepare(
          `INSERT INTO sessions
              (id, agent_group_id, messaging_group_id, thread_id, logical_channel_id,
               status, container_status, last_active, created_at)
             VALUES (@id, @agent_group_id, @messaging_group_id, @thread_id, @logical_channel_id,
               @status, @container_status, @last_active, @created_at)`,
        )
        .run(s);
    }
    rawDb.pragma('foreign_keys = ON');
    initSessionFolder(A, S1.id);
    initSessionFolder(A, S2.id);
    initSessionFolder(B, SB.id);

    createDestination({
      agent_group_id: A,
      local_name: 'b',
      target_type: 'agent',
      target_id: B,
      created_at: now(),
    });
    createDestination({
      agent_group_id: B,
      local_name: 'a',
      target_type: 'agent',
      target_id: A,
      created_at: now(),
    });
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('forward direction: stamps source_session_id on the target inbound row', async () => {
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1',
        platform_id: B,
        content: JSON.stringify({ text: 'hello B' }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    expect(bRows[0].platform_id).toBe(A);
    expect(bRows[0].source_session_id).toBe(S1.id);
  });

  it('reply direction: routes back to the originating session, not the newest', async () => {
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1',
        platform_id: B,
        content: JSON.stringify({ text: 'ping' }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    const yId = bRows[0].id;

    await routeAgentMessage(
      {
        id: 'msg-from-B',
        platform_id: A,
        content: JSON.stringify({ text: 'pong' }),
        in_reply_to: yId,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);

    expect(s1Rows).toHaveLength(1);
    expect(s1Rows[0].platform_id).toBe(B);
    expect(JSON.parse(s1Rows[0].content).text).toBe('pong');
    expect(s2Rows).toHaveLength(0);
  });

  it('fallback: a2a with no in_reply_to falls through to newest-session lookup', async () => {
    await routeAgentMessage(
      {
        id: 'msg-from-B-fresh',
        platform_id: A,
        content: JSON.stringify({ text: 'unsolicited' }),
        in_reply_to: null,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('peer-affinity fallback: with no in_reply_to, routes to most recent peer-source session', async () => {
    await routeAgentMessage(
      {
        id: 'msg-from-A-S1-pre',
        platform_id: B,
        content: JSON.stringify({ text: 'context-establishing' }),
        in_reply_to: null,
      },
      S1,
    );

    await routeAgentMessage(
      {
        id: 'msg-from-B-followup',
        platform_id: A,
        content: JSON.stringify({ text: 'standing by' }),
        in_reply_to: null,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(1);
    expect(JSON.parse(s1Rows[0].content).text).toBe('standing by');
    expect(s2Rows).toHaveLength(0);
  });

  it('stale origin fallback: closed origin session falls through to newest active', async () => {
    await routeAgentMessage(
      { id: 'msg-fwd', platform_id: B, content: JSON.stringify({ text: 'hello' }), in_reply_to: null },
      S1,
    );
    const bRows = readInbound(B, SB.id);
    const inboundId = bRows[0].id;

    updateSession(S1.id, { status: 'closed' });

    await routeAgentMessage(
      { id: 'msg-reply-stale', platform_id: A, content: JSON.stringify({ text: 'reply' }), in_reply_to: inboundId },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('cross-agent-group guard: origin session belonging to wrong agent group is rejected', async () => {
    const C = 'ag-C';
    const rawDb = getDb();
    rawDb.pragma('foreign_keys = OFF');
    rawDb.exec('DROP INDEX IF EXISTS idx_sessions_unique_active');
    rawDb
      .prepare(`INSERT OR IGNORE INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)`)
      .run(C, 'C', 'c', now());
    const SC: Session = {
      id: 'sess-C',
      agent_group_id: C,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: '2026-03-01T00:00:00.000Z',
    };
    rawDb
      .prepare(
        `INSERT INTO sessions
          (id, agent_group_id, messaging_group_id, thread_id, logical_channel_id,
           status, container_status, last_active, created_at)
         VALUES (@id, @agent_group_id, @messaging_group_id, @thread_id, @logical_channel_id,
           @status, @container_status, @last_active, @created_at)`,
      )
      .run(SC);
    rawDb.pragma('foreign_keys = ON');
    initSessionFolder(C, SC.id);
    createDestination({ agent_group_id: C, local_name: 'b', target_type: 'agent', target_id: B, created_at: now() });

    await routeAgentMessage(
      { id: 'msg-from-C', platform_id: B, content: JSON.stringify({ text: 'from C' }), in_reply_to: null },
      SC,
    );
    const bRows = readInbound(B, SB.id);
    const cInboundId = bRows.find((r) => r.platform_id === C)!.id;

    await routeAgentMessage(
      {
        id: 'msg-reply-tamper',
        platform_id: A,
        content: JSON.stringify({ text: 'misdirected' }),
        in_reply_to: cInboundId,
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('in_reply_to referencing a non-a2a row falls through to newest session', async () => {
    writeSessionMessage(B, SB.id, {
      id: 'channel-msg-1',
      kind: 'chat',
      timestamp: now(),
      platformId: 'user-123',
      channelType: 'slack',
      threadId: null,
      content: 'hello from slack',
    });

    await routeAgentMessage(
      {
        id: 'msg-reply-channel',
        platform_id: A,
        content: JSON.stringify({ text: 'response' }),
        in_reply_to: 'channel-msg-1',
      },
      SB,
    );

    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(s1Rows).toHaveLength(0);
    expect(s2Rows).toHaveLength(1);
  });

  it('self-message is allowed without a destination row', async () => {
    await routeAgentMessage(
      { id: 'self-msg', platform_id: A, content: JSON.stringify({ text: 'self-note' }), in_reply_to: null },
      S1,
    );

    const s2Rows = readInbound(A, S2.id);
    expect(s2Rows).toHaveLength(1);
    expect(JSON.parse(s2Rows[0].content).text).toBe('self-note');
  });

  it('BUG: no volume cap on a2a routing — unbounded ping-pong is allowed', async () => {
    const errors: string[] = [];
    for (let i = 0; i < 20; i++) {
      try {
        await routeAgentMessage(
          { id: `ping-${i}`, platform_id: B, content: JSON.stringify({ text: `ping ${i}` }), in_reply_to: null },
          S1,
        );
        await routeAgentMessage(
          { id: `pong-${i}`, platform_id: A, content: JSON.stringify({ text: `pong ${i}` }), in_reply_to: null },
          SB,
        );
      } catch (e) {
        errors.push((e as Error).message);
        break;
      }
    }
    const bRows = readInbound(B, SB.id);
    const s1Rows = readInbound(A, S1.id);
    const s2Rows = readInbound(A, S2.id);
    expect(errors).toHaveLength(0);
    expect(bRows).toHaveLength(20);
    expect(s1Rows.length + s2Rows.length).toBe(20);
  });

  it('a retried delivery of the same outbound row writes the target row once', async () => {
    const message = { id: 'retried-out', platform_id: B, content: JSON.stringify({ text: 'once' }), in_reply_to: null };
    await routeAgentMessage(message, S1);
    await routeAgentMessage(message, S1);
    expect(readInbound(B, SB.id)).toHaveLength(1);
  });

  it('file forwarding: copies bytes from source outbox to target inbox', async () => {
    const outboxDir = path.join(sessionDir(A, S1.id), 'outbox', 'msg-with-file');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'report.pdf'), 'fake-pdf-bytes');

    await routeAgentMessage(
      {
        id: 'msg-with-file',
        platform_id: B,
        content: JSON.stringify({ text: 'see attached', files: ['report.pdf'] }),
        in_reply_to: null,
      },
      S1,
    );

    const bRows = readInbound(B, SB.id);
    expect(bRows).toHaveLength(1);
    const parsed = JSON.parse(bRows[0].content);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].name).toBe('report.pdf');
    expect(parsed.attachments[0].type).toBe('file');

    const targetPath = path.join(sessionDir(B, SB.id), parsed.attachments[0].localPath);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf-8')).toBe('fake-pdf-bytes');
  });
});

describe('forwardAttachedFiles symlink guard', () => {
  const SRC = 'ag-src';
  const TGT = 'ag-tgt';
  const srcSession = 'sess-src';
  const tgtSession = 'sess-tgt';
  const msgId = 'msg-1';

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });
  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  function makeOutbox(): string {
    const dir = path.join(sessionDir(SRC, srcSession), 'outbox', msgId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const src = { agentGroupId: SRC, sessionId: srcSession, messageId: msgId };
  const tgt = { agentGroupId: TGT, sessionId: tgtSession, messageId: 'tin' };

  it('forwards a regular file', () => {
    const dir = makeOutbox();
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'bytes');
    const out = forwardAttachedFiles({ ...src, filenames: ['ok.txt'] }, tgt);
    expect(out).toHaveLength(1);
    const dst = path.join(sessionDir(TGT, tgtSession), out[0].localPath);
    expect(fs.readFileSync(dst, 'utf-8')).toBe('bytes');
  });

  it('skips a safe-named symlink whose target escapes the outbox (exfil attempt)', () => {
    const dir = makeOutbox();
    const secret = path.join(TEST_DIR, 'secret.txt');
    fs.writeFileSync(secret, 'TOP-SECRET');
    fs.symlinkSync(secret, path.join(dir, 'ok.txt'));
    const out = forwardAttachedFiles({ ...src, filenames: ['ok.txt'] }, tgt);
    expect(out).toHaveLength(0);
    const dst = path.join(sessionDir(TGT, tgtSession), 'inbox', 'tin', 'ok.txt');
    expect(fs.existsSync(dst)).toBe(false);
  });

  it('forwards nothing when the source outbox dir itself is a symlink', () => {
    const real = path.join(TEST_DIR, 'real-outbox');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'ok.txt'), 'bytes');
    const outboxPath = path.join(sessionDir(SRC, srcSession), 'outbox', msgId);
    fs.mkdirSync(path.dirname(outboxPath), { recursive: true });
    fs.symlinkSync(real, outboxPath);
    const out = forwardAttachedFiles({ ...src, filenames: ['ok.txt'] }, tgt);
    expect(out).toHaveLength(0);
  });

  it('rejects a traversal-shaped source message id', () => {
    const out = forwardAttachedFiles({ ...src, messageId: '../escape', filenames: ['ok.txt'] }, tgt);
    expect(out).toHaveLength(0);
  });
});

describe('forwardAttachedFiles target-side symlink guard (#2828, CWE-59)', () => {
  const SRC = 'ag-src2';
  const TGT = 'ag-tgt2';
  const srcSession = 'sess-src2';
  const tgtSession = 'sess-tgt2';
  const msgId = 'msg-1';

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
  });
  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  function makeOutbox(): string {
    const dir = path.join(sessionDir(SRC, srcSession), 'outbox', msgId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const src = { agentGroupId: SRC, sessionId: srcSession, messageId: msgId };

  it('skips a symlinked target inbox root, writes nothing outside', () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const dir = makeOutbox();
    fs.writeFileSync(path.join(dir, 'pwn.txt'), 'attacker-bytes');

    const canaryDir = path.join(TEST_DIR, 'canary-outside-inbox-root');
    fs.mkdirSync(canaryDir, { recursive: true });

    const targetInbox = path.join(sessionDir(TGT, tgtSession), 'inbox');
    fs.mkdirSync(path.dirname(targetInbox), { recursive: true });
    fs.symlinkSync(canaryDir, targetInbox);

    const out = forwardAttachedFiles(
      { ...src, filenames: ['pwn.txt'] },
      {
        agentGroupId: TGT,
        sessionId: tgtSession,
        messageId: 'evil-root',
      },
    );

    expect(out).toHaveLength(0);
    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('skips a symlinked target inbox/<msgId> subdir, writes nothing outside', () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const dir = makeOutbox();
    fs.writeFileSync(path.join(dir, 'pwn.txt'), 'attacker-bytes');

    const canaryDir = path.join(TEST_DIR, 'canary-outside-subdir');
    fs.mkdirSync(canaryDir, { recursive: true });

    const targetMsgId = 'evil-subdir-msg';
    const realInbox = path.join(sessionDir(TGT, tgtSession), 'inbox');
    fs.mkdirSync(realInbox, { recursive: true });
    fs.symlinkSync(canaryDir, path.join(realInbox, targetMsgId));

    const out = forwardAttachedFiles(
      { ...src, filenames: ['pwn.txt'] },
      {
        agentGroupId: TGT,
        sessionId: tgtSession,
        messageId: targetMsgId,
      },
    );

    expect(out).toHaveLength(0);
    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('refuses a pre-existing symlinked destination file (COPYFILE_EXCL)', () => {
    const warnSpy = vi.spyOn(log, 'warn');
    const dir = makeOutbox();
    fs.writeFileSync(path.join(dir, 'doc.txt'), 'attacker-bytes');

    const canaryFile = path.join(TEST_DIR, 'canary-dst-target.txt');
    fs.writeFileSync(canaryFile, 'original-canary');

    const targetMsgId = 'fixed-evil-dst';
    const realInboxSubdir = path.join(sessionDir(TGT, tgtSession), 'inbox', targetMsgId);
    fs.mkdirSync(realInboxSubdir, { recursive: true });
    fs.symlinkSync(canaryFile, path.join(realInboxSubdir, 'doc.txt'));

    const out = forwardAttachedFiles(
      { ...src, filenames: ['doc.txt'] },
      {
        agentGroupId: TGT,
        sessionId: tgtSession,
        messageId: targetMsgId,
      },
    );

    expect(out).toHaveLength(0);
    expect(fs.readFileSync(canaryFile, 'utf-8')).toBe('original-canary');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('regression: a normal forward into a fresh target inbox still works', () => {
    const dir = makeOutbox();
    fs.writeFileSync(path.join(dir, 'ok.txt'), 'legit-bytes');

    const out = forwardAttachedFiles(
      { ...src, filenames: ['ok.txt'] },
      {
        agentGroupId: TGT,
        sessionId: tgtSession,
        messageId: 'ok-msg',
      },
    );

    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('ok.txt');
    const dst = path.join(sessionDir(TGT, tgtSession), out[0].localPath);
    expect(fs.readFileSync(dst, 'utf-8')).toBe('legit-bytes');
  });
});

describe('routeAgentMessage unauthorized destination fail-fast', () => {
  const SRC = 'ag-unauth-src';
  const TGT = 'ag-unauth-tgt';
  let srcSession: Session;

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    createAgentGroup({ id: SRC, name: 'Src', folder: 'unauth-src', created_at: now() });
    createAgentGroup({ id: TGT, name: 'Tgt', folder: 'unauth-tgt', created_at: now() });

    srcSession = {
      id: 'sess-unauth-src',
      agent_group_id: SRC,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    };
    getDb()
      .prepare(
        `INSERT INTO sessions
            (id, agent_group_id, messaging_group_id, thread_id, logical_channel_id,
             status, container_status, last_active, created_at)
           VALUES (@id, @agent_group_id, @messaging_group_id, @thread_id, @logical_channel_id,
             @status, @container_status, @last_active, @created_at)`,
      )
      .run(srcSession);
    initSessionFolder(SRC, srcSession.id);
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('rejects with PermanentDeliveryError instead of a plain retryable Error', async () => {
    await expect(routeAgentMessage({ id: 'msg-unauth', platform_id: TGT, content: 'hi' }, srcSession)).rejects.toThrow(
      PermanentDeliveryError,
    );
  });

  it('carries a stable reason/errorClass for the runtime-event evidence contract', async () => {
    let caught: unknown;
    try {
      await routeAgentMessage({ id: 'msg-unauth-2', platform_id: TGT, content: 'hi' }, srcSession);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PermanentDeliveryError);
    const permanentErr = caught as PermanentDeliveryError;
    expect(permanentErr.reason).toBe('unauthorized-agent-destination');
    expect(permanentErr.errorClass).toBe('AuthorizationError');
    expect(permanentErr.message).toContain('unauthorized agent-to-agent');
  });

  it('self-messages (source === target) remain allowed without a destination row', async () => {
    await expect(
      routeAgentMessage({ id: 'msg-self', platform_id: SRC, content: 'note to self' }, srcSession),
    ).resolves.not.toThrow();
  });
});

describe('routeAgentMessage fallback skips audit-run and backend sessions', () => {
  const SRC = 'ag-fallback-src';
  const TGT = 'ag-fallback-tgt';
  let srcSession: Session;

  function setCreatedAt(sessionId: string, createdAt: string): void {
    getDb().prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(createdAt, sessionId);
  }

  function inboundCount(sessionId: string): number {
    return readInbound(TGT, sessionId).length;
  }

  function sendFresh(id: string): Promise<void> {
    return routeAgentMessage(
      { id, platform_id: TGT, content: JSON.stringify({ text: 'ping' }), in_reply_to: null },
      srcSession,
    );
  }

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    createAgentGroup({ id: SRC, name: 'Src', folder: 'fallback-src', created_at: now() });
    createAgentGroup({ id: TGT, name: 'Tgt', folder: 'fallback-tgt', created_at: now() });
    createMessagingGroup({
      id: 'mg-fallback-chat',
      channel_type: 'telegram',
      platform_id: 'telegram:-100200300',
      name: 'Chat',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    createDestination({
      agent_group_id: SRC,
      local_name: 'tgt',
      target_type: 'agent',
      target_id: TGT,
      created_at: now(),
    });

    srcSession = resolveSession(SRC, null, null, 'agent-shared').session;
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('delivers to the chat session while a newer audit run is active', async () => {
    const chat = resolveSession(TGT, 'mg-fallback-chat', null, 'shared').session;
    setCreatedAt(chat.id, '2026-01-01T00:00:00.000Z');
    const audit = resolveAuditorRunSession(TGT, '2026-01-02').session;
    setCreatedAt(audit.id, '2026-01-02T00:00:00.000Z');

    await sendFresh('a2a-fresh-1');

    expect(inboundCount(audit.id)).toBe(0);
    expect(inboundCount(chat.id)).toBe(1);
  });

  it('delivers to the chat session while a newer backend session is active', async () => {
    const chat = resolveSession(TGT, 'mg-fallback-chat', null, 'shared').session;
    setCreatedAt(chat.id, '2026-01-01T00:00:00.000Z');
    const backend = resolveBackendSession(TGT).session;
    setCreatedAt(backend.id, '2026-01-02T00:00:00.000Z');

    await sendFresh('a2a-fresh-2');

    expect(inboundCount(backend.id)).toBe(0);
    expect(inboundCount(chat.id)).toBe(1);
  });

  it('creates a shared session instead of joining a lone audit run', async () => {
    const audit = resolveAuditorRunSession(TGT, '2026-01-02').session;

    await sendFresh('a2a-fresh-3');

    expect(inboundCount(audit.id)).toBe(0);
    const active = getDb()
      .prepare("SELECT id, messaging_group_id, thread_id FROM sessions WHERE agent_group_id = ? AND status = 'active'")
      .all(TGT) as Array<{ id: string; messaging_group_id: string | null; thread_id: string | null }>;
    const shared = active.find((s) => s.id !== audit.id);
    expect(shared).toMatchObject({ messaging_group_id: null, thread_id: null });
    expect(inboundCount(shared!.id)).toBe(1);
  });
});
