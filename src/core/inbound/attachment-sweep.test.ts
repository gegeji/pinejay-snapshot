import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { sweepAttachments, ATTACHMENT_TTL_MS } from './attachment-sweep.js';

function mkInbox(
  root: string,
  agent: string,
  session: string,
  msg: string,
  files: Array<{ name: string; size: number; ageMs: number }>,
) {
  const dir = path.join(root, 'data', 'v2-sessions', agent, session, 'inbox', msg);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  for (const f of files) {
    const p = path.join(dir, f.name);
    fs.writeFileSync(p, Buffer.alloc(f.size, 0));
    const t = new Date(now - f.ageMs);
    fs.utimesSync(p, t, t);
  }
  const folderT = new Date(now - Math.max(...files.map((f) => f.ageMs)));
  fs.utimesSync(dir, folderT, folderT);
}

describe('sweepAttachments: TTL', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-sweep-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('deletes folder older than TTL', () => {
    mkInbox(tmp, 'g1', 's1', 'm-old', [{ name: 'x.jpg', size: 1024, ageMs: ATTACHMENT_TTL_MS + 1000 }]);
    mkInbox(tmp, 'g1', 's1', 'm-new', [{ name: 'y.jpg', size: 1024, ageMs: 60_000 }]);

    const result = sweepAttachments({ baseDir: path.join(tmp, 'data', 'v2-sessions'), isPending: () => false });

    expect(result.deletedFolders.map((d) => d.messageId).sort()).toEqual(['m-old']);
    expect(fs.existsSync(path.join(tmp, 'data', 'v2-sessions', 'g1', 's1', 'inbox', 'm-old'))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'data', 'v2-sessions', 'g1', 's1', 'inbox', 'm-new'))).toBe(true);
  });
});

describe('sweepAttachments: pending protection', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-sweep-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('does not delete pending message folders even if past TTL', () => {
    mkInbox(tmp, 'g1', 's1', 'm-pending', [{ name: 'x.jpg', size: 1024, ageMs: ATTACHMENT_TTL_MS + 1000 }]);
    const result = sweepAttachments({
      baseDir: path.join(tmp, 'data', 'v2-sessions'),
      isPending: (_agentGroupId, _sessionId, messageId) => messageId === 'm-pending',
    });
    expect(result.deletedFolders).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'data', 'v2-sessions', 'g1', 's1', 'inbox', 'm-pending'))).toBe(true);
  });
});

describe('sweepAttachments: size cap LRU', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-sweep-'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('evicts oldest folders until under size cap', () => {
    const tinyCap = 4 * 1024; // 4KB
    mkInbox(tmp, 'g1', 's1', 'm-oldest', [{ name: 'a.jpg', size: 2048, ageMs: 7 * 24 * 3600 * 1000 }]);
    mkInbox(tmp, 'g1', 's1', 'm-middle', [{ name: 'b.jpg', size: 2048, ageMs: 3 * 24 * 3600 * 1000 }]);
    mkInbox(tmp, 'g1', 's1', 'm-newest', [{ name: 'c.jpg', size: 2048, ageMs: 60_000 }]);

    const result = sweepAttachments({
      baseDir: path.join(tmp, 'data', 'v2-sessions'),
      isPending: () => false,
      sizeCap: tinyCap,
    });

    expect(result.deletedFolders.map((d) => d.messageId).sort()).toEqual(['m-middle', 'm-oldest']);
    expect(fs.existsSync(path.join(tmp, 'data', 'v2-sessions', 'g1', 's1', 'inbox', 'm-newest'))).toBe(true);
  });
});

describe('sweepAttachments: returns empty when base missing', () => {
  it('handles missing data dir gracefully', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-sweep-'));
    const result = sweepAttachments({
      baseDir: path.join(tmp, 'does-not-exist'),
      isPending: () => false,
    });
    expect(result.deletedFolders).toEqual([]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
