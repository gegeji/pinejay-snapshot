import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-session-manager-test';

vi.mock('../../shared/config.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/config.js')>('../../shared/config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

vi.mock('../../shared/log.js', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const {
  extractAttachmentFiles,
  readOutboxFiles,
  writeHostOutboxFile,
  sessionDir,
  writeSessionMessage,
  openInboundDb,
  initSessionFolder,
  outboundDbPath,
  sessionHasProcessingClaim,
} = await import('./session-manager.js');
const { default: Database } = await import('better-sqlite3');
const { OUTBOUND_SCHEMA } = await import('../../shared/db/schema.js');

const AGENT = 'test_agent';
const SESSION = 'test_session';
const MESSAGE = 'msg_123';

function inboxDir(): string {
  return path.join(sessionDir(AGENT, SESSION), 'inbox', MESSAGE);
}

function outboxDir(): string {
  return path.join(sessionDir(AGENT, SESSION), 'outbox', MESSAGE);
}

function attachmentPayload(name: string, dataB64 = Buffer.from('x').toString('base64')) {
  return JSON.stringify({
    attachments: [{ name, data: dataB64 }],
  });
}

function findAnyWritten(root: string, needle: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (full.includes(needle)) out.push(full);
    }
  }
  walk(root);
  return out;
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('CR-3: extractAttachmentFiles rejects path-traversal names', () => {
  it('rejects parent-directory traversal (../../etc/passwd)', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload('../../etc/passwd'));
    expect(findAnyWritten(TEST_DIR, 'passwd')).toEqual([]);
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(0);
  });

  it('rejects absolute paths (/etc/passwd)', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload('/etc/passwd'));
    expect(findAnyWritten(TEST_DIR, 'passwd')).toEqual([]);
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(0);
  });

  it('Windows-style backslash traversal (..\\..\\foo) cannot escape session dir on POSIX', () => {
    const raw = '..\\..\\foo';
    extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload(raw));
    const written = findAnyWritten(TEST_DIR, 'foo');
    for (const p of written) {
      expect(p.startsWith(inboxDir())).toBe(true);
    }
  });

  it('rejects null-byte injection (file\\0.txt)', () => {
    const raw = `file${String.fromCharCode(0)}.txt`;
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload(raw));
    expect(findAnyWritten(TEST_DIR, 'file')).toEqual([]);
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(0);
  });

  it('accepts a normal filename (image.png)', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload('image.png'));
    const written = fs.readFileSync(path.join(inboxDir(), 'image.png'));
    expect(written.toString()).toBe('x');
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].localPath).toBe(`inbox/${MESSAGE}/image.png`);
    expect(parsed.attachments[0].data).toBeUndefined();
  });
});

describe('CR-3b: extractAttachmentFiles rejects a symlinked inbox root', () => {
  it('does not write an attachment outside the session root via a symlinked inbox root', () => {
    const canaryDir = path.join(TEST_DIR, 'canary-outside-root');
    fs.mkdirSync(canaryDir, { recursive: true });

    fs.mkdirSync(sessionDir(AGENT, SESSION), { recursive: true });
    fs.symlinkSync(canaryDir, path.join(sessionDir(AGENT, SESSION), 'inbox'));

    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload('pwn.txt'));

    expect(fs.readdirSync(canaryDir)).toHaveLength(0);
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(0);
  });

  it('regression: a normal (non-symlinked) inbox root still accepts attachments', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentPayload('image.png'));
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(1);
    expect(fs.readFileSync(path.join(inboxDir(), 'image.png')).toString()).toBe('x');
  });
});

describe('CR-4: readOutboxFiles rejects path-traversal names', () => {
  it('reads a Host-generated PNG through the ordinary attachment path with its MIME type', () => {
    writeHostOutboxFile(AGENT, SESSION, MESSAGE, 'weather-123.png', Buffer.from('weather-bytes'));
    const files = readOutboxFiles(AGENT, SESSION, MESSAGE, ['weather-123.png']);
    expect(files?.[0]).toMatchObject({ filename: 'weather-123.png', mimeType: 'image/png' });
    expect(files?.[0]?.data.toString()).toBe('weather-bytes');
  });
  it('refuses to stage a Host file through a symlinked message folder', () => {
    const outside = path.join(TEST_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.dirname(outboxDir()), { recursive: true });
    fs.symlinkSync(outside, path.join(path.dirname(outboxDir()), 'host-symlink'));
    expect(() => writeHostOutboxFile(AGENT, SESSION, 'host-symlink', 'weather.png', Buffer.from('bytes'))).toThrow(
      'Unsafe Host',
    );
    expect(fs.existsSync(path.join(outside, 'weather.png'))).toBe(false);
  });
  beforeEach(() => {
    fs.mkdirSync(outboxDir(), { recursive: true });
    fs.writeFileSync(path.join(outboxDir(), 'image.png'), 'real-image-bytes');
    fs.writeFileSync(path.join(TEST_DIR, 'secret.txt'), 'TOP-SECRET');
  });

  it('rejects parent-directory traversal (../../etc/passwd)', () => {
    const out = readOutboxFiles(AGENT, SESSION, MESSAGE, ['../../etc/passwd']);
    expect(out).toBeUndefined();
  });

  it('rejects absolute paths (/etc/passwd)', () => {
    const out = readOutboxFiles(AGENT, SESSION, MESSAGE, ['/etc/passwd']);
    expect(out).toBeUndefined();
  });

  it('rejects targeted exfiltration via relative traversal to TEST_DIR/secret.txt', () => {
    expect(fs.existsSync(path.join(TEST_DIR, 'secret.txt'))).toBe(true);
    const relFromOutbox = path.relative(outboxDir(), path.join(TEST_DIR, 'secret.txt'));
    expect(relFromOutbox.startsWith('..')).toBe(true);
    const out = readOutboxFiles(AGENT, SESSION, MESSAGE, [relFromOutbox]);
    if (out) {
      for (const f of out) {
        expect(f.data.toString()).not.toBe('TOP-SECRET');
      }
    } else {
      expect(out).toBeUndefined();
    }
  });

  it('rejects null-byte injection (file\\0.png)', () => {
    const raw = `file${String.fromCharCode(0)}.png`;
    const out = readOutboxFiles(AGENT, SESSION, MESSAGE, [raw]);
    expect(out).toBeUndefined();
  });

  it('accepts a normal filename (image.png)', () => {
    const out = readOutboxFiles(AGENT, SESSION, MESSAGE, ['image.png']);
    expect(out).toBeDefined();
    expect(out).toHaveLength(1);
    expect(out![0].filename).toBe('image.png');
    expect(out![0].data.toString()).toBe('real-image-bytes');
  });
});

describe('extractAttachmentFiles: filename extension derivation', () => {
  function attachmentWithMime(name: string | undefined, mime: string, dataB64 = Buffer.from('x').toString('base64')) {
    const att: Record<string, unknown> = { data: dataB64, mime_type: mime, type: 'image' };
    if (name !== undefined) att.name = name;
    return JSON.stringify({ attachments: [att] });
  }

  it('appends .jpg when name missing and mime is image/jpeg', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentWithMime(undefined, 'image/jpeg'));
    const parsed = JSON.parse(out);
    expect(parsed.attachments).toHaveLength(1);
    const localPath = parsed.attachments[0].localPath as string;
    expect(localPath).toMatch(/^inbox\/[^/]+\/image-\d+\.jpg$/);
    const onDisk = path.join(sessionDir(AGENT, SESSION), localPath);
    expect(fs.existsSync(onDisk)).toBe(true);
  });

  it('keeps explicit name with extension untouched', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentWithMime('photo.png', 'image/png'));
    const parsed = JSON.parse(out);
    expect(parsed.attachments[0].localPath).toBe(`inbox/${MESSAGE}/photo.png`);
  });

  it('appends extension to explicit name lacking one', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentWithMime('photo', 'image/png'));
    const parsed = JSON.parse(out);
    expect(parsed.attachments[0].localPath).toBe(`inbox/${MESSAGE}/photo.png`);
  });

  it('falls back to attachment-<ts> with no extension when MIME unknown and name missing', () => {
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, attachmentWithMime(undefined, 'application/x-unknown'));
    const parsed = JSON.parse(out);
    const localPath = parsed.attachments[0].localPath as string;
    expect(localPath).toMatch(/^inbox\/[^/]+\/image-\d+$/);
  });

  it('sniffs JPEG content and appends .jpg when BOTH name and mime are missing (Telegram/WeChat photo)', () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const payload = JSON.stringify({
      attachments: [{ data: jpegBytes.toString('base64'), type: 'image' }],
    });
    const out = extractAttachmentFiles(AGENT, SESSION, MESSAGE, payload);
    const parsed = JSON.parse(out);
    const localPath = parsed.attachments[0].localPath as string;
    expect(localPath).toMatch(/^inbox\/[^/]+\/image-\d+\.jpg$/);
    const onDisk = path.join(sessionDir(AGENT, SESSION), localPath);
    expect(fs.existsSync(onDisk)).toBe(true);
    expect(fs.readFileSync(onDisk).equals(jpegBytes)).toBe(true);
  });

  it('uses video- prefix for video type when name missing', () => {
    const out = extractAttachmentFiles(
      AGENT,
      SESSION,
      MESSAGE,
      JSON.stringify({
        attachments: [{ data: Buffer.from('x').toString('base64'), mime_type: 'video/mp4', type: 'video' }],
      }),
    );
    const parsed = JSON.parse(out);
    const localPath = parsed.attachments[0].localPath as string;
    expect(localPath).toMatch(/^inbox\/[^/]+\/video-\d+\.mp4$/);
  });

  it('respects canonical schema marker (writes local_path snake_case)', () => {
    const out = extractAttachmentFiles(
      AGENT,
      SESSION,
      MESSAGE,
      JSON.stringify({
        schema: 'nanoclaw.inbound.v1',
        attachments: [{ data: Buffer.from('x').toString('base64'), mime_type: 'image/png', type: 'image' }],
      }),
    );
    const parsed = JSON.parse(out);
    expect(parsed.attachments[0].local_path).toMatch(/^inbox\/[^/]+\/image-\d+\.png$/);
    expect(parsed.attachments[0].localPath).toBeUndefined();
    expect(parsed.attachments[0].status).toBe('available');
  });
});

const { __resetInflowGuardStateForTest, ATTACHMENT_SIZE_LIMIT_BYTES } = await import('../inbound/inflow-guard.js');
const { initTestDb, closeDb, runMigrations } = await import('../../shared/db/index.js');
const { getRuntimeEvents } = await import('../../shared/db/runtime-events.js');

describe('writeSessionMessage: inflow guard integration', () => {
  const GUARD_SESSION = 'test_guard_session';

  beforeEach(() => {
    __resetInflowGuardStateForTest();
    const db = initTestDb();
    runMigrations(db);
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initSessionFolder(AGENT, GUARD_SESSION);
  });

  afterEach(() => {
    closeDb();
  });

  it('drops oversized attachment and writes runtime event', () => {
    const oversized = Buffer.alloc(ATTACHMENT_SIZE_LIMIT_BYTES + 1024, 1).toString('base64');
    const msgId = `mover-${Date.now()}`;
    writeSessionMessage(AGENT, GUARD_SESSION, {
      id: msgId,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      content: JSON.stringify({ text: 'hi', attachments: [{ type: 'image', name: 'big.jpg', data: oversized }] }),
    });
    const db = openInboundDb(AGENT, GUARD_SESSION);
    try {
      const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get(msgId) as { content: string };
      const parsed = JSON.parse(row.content);
      expect(parsed.attachments).toEqual([]);
      expect(parsed.text).toBe('hi');
    } finally {
      db.close();
    }
    const events = getRuntimeEvents({ sessionId: GUARD_SESSION, kinds: ['security.attachment-rejected'] });
    const rejected = events.filter((e) => {
      try {
        const d = JSON.parse(e.detail_json) as { reason?: string };
        return d.reason === 'size';
      } catch {
        return false;
      }
    });
    expect(rejected.length).toBeGreaterThanOrEqual(1);
  });
});

describe('writeSessionMessage: deleted session folder recovery', () => {
  beforeEach(() => {
    const db = initTestDb();
    runMigrations(db);
  });

  afterEach(() => closeDb());

  it('re-provisions inbound.db and writes the next message', () => {
    initSessionFolder(AGENT, SESSION);
    fs.rmSync(sessionDir(AGENT, SESSION), { recursive: true, force: true });

    writeSessionMessage(AGENT, SESSION, {
      id: 'after-reset',
      kind: 'chat',
      timestamp: new Date().toISOString(),
      content: JSON.stringify({ text: 'still here?' }),
    });

    const db = openInboundDb(AGENT, SESSION);
    try {
      const row = db.prepare('SELECT content FROM messages_in WHERE id = ?').get('after-reset') as {
        content: string;
      };
      expect(JSON.parse(row.content).text).toBe('still here?');
    } finally {
      db.close();
    }
  });
});

describe('sessionHasProcessingClaim', () => {
  function outbound(): InstanceType<typeof Database> {
    fs.mkdirSync(sessionDir(AGENT, SESSION), { recursive: true });
    const db = new Database(outboundDbPath(AGENT, SESSION));
    db.exec(OUTBOUND_SCHEMA);
    return db;
  }

  it('is true only while a row is still claimed as processing', () => {
    const db = outbound();
    try {
      expect(sessionHasProcessingClaim(AGENT, SESSION)).toBe(false);
      db.prepare('INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, ?, ?)').run(
        'm1',
        'processing',
        new Date().toISOString(),
      );
      expect(sessionHasProcessingClaim(AGENT, SESSION)).toBe(true);
      db.prepare("UPDATE processing_ack SET status = 'completed' WHERE message_id = 'm1'").run();
      expect(sessionHasProcessingClaim(AGENT, SESSION)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('is false when the session has no outbound database or it cannot be read', () => {
    expect(sessionHasProcessingClaim(AGENT, 'no-such-session')).toBe(false);
    fs.mkdirSync(sessionDir(AGENT, SESSION), { recursive: true });
    fs.writeFileSync(outboundDbPath(AGENT, SESSION), 'not a database');
    expect(sessionHasProcessingClaim(AGENT, SESSION)).toBe(false);
  });
});
