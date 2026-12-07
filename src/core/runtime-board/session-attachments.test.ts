import { closeSync, fstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { closeDb } from '../../shared/db/connection.js';
import { createSession } from '../../shared/db/sessions.js';
import { resolveSessionAttachment, streamAttachment } from './session-attachments.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let root = '';

vi.mock('../session/session-manager.js', () => ({
  sessionDir: (agentGroupId: string, sessionId: string) => join(root, agentGroupId, sessionId),
  sentImagesDir: (agentGroupId: string, sessionId: string) => join(root, agentGroupId, '.sent-images', sessionId),
}));

function addSession(id: string): string {
  createSession({
    id,
    agent_group_id: 'ag-files',
    messaging_group_id: null,
    thread_id: id,
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: '2026-10-01T00:00:00.000Z',
  });
  return join(root, 'ag-files', id);
}

function put(dir: string, area: string, messageId: string, name: string, body = 'bytes'): string {
  mkdirSync(join(dir, area, messageId), { recursive: true });
  const file = join(dir, area, messageId, name);
  writeFileSync(file, body);
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-attachments-'));
  initMigratedTestDb();
  createAgentGroup({
    id: 'ag-files',
    name: 'files group',
    folder: 'groups/files',
    created_at: '2026-10-01T00:00:00.000Z',
  });
});

afterEach(() => {
  closeDb();
  rmSync(root, { recursive: true, force: true });
});

describe('resolveSessionAttachment', () => {
  it('serves an image inline with a pinned type and no sniffing', () => {
    const dir = addSession('sess-a');
    put(dir, 'inbox', 'msg-1', 'photo.JPG');
    const result = resolveSessionAttachment('sess-a', 'inbox', 'msg-1', 'photo.JPG');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.headers['content-type']).toBe('image/jpeg');
    expect(result.headers['content-disposition']).toMatch(/^inline;/);
    expect(result.headers['x-content-type-options']).toBe('nosniff');
    closeSync(result.fd);
  });

  it('accepts the message ids the inbox really uses, colons included, and a name that starts with dots', () => {
    const dir = addSession('sess-a');
    const id = '-1003941184946:11552:qa2_agent';
    put(dir, 'inbox', id, '..dots.png');
    const result = resolveSessionAttachment('sess-a', 'inbox', id, '..dots.png');
    expect(result.ok).toBe(true);
    if (result.ok) closeSync(result.fd);
  });

  it('refuses a segment that decodes to a separator or traversal', () => {
    const dir = addSession('sess-a');
    put(dir, 'inbox', 'msg-1', 'ok.png');
    for (const id of ['a/b', '..', '.', 'a\\b', 'a\0b'])
      expect(resolveSessionAttachment('sess-a', 'inbox', id, 'ok.png')).toEqual({ ok: false, status: 400 });
  });

  it('serves a document as a download and keeps a non-ASCII name intact', () => {
    const dir = addSession('sess-a');
    put(dir, 'outbox', 'out-1', '报告.pdf');
    const result = resolveSessionAttachment('sess-a', 'outbox', 'out-1', '报告.pdf');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.headers['content-disposition']).toMatch(/^attachment;/);
    expect(result.headers['content-disposition']).toContain(encodeURIComponent('报告.pdf'));
    closeSync(result.fd);
  });

  it('serves an image kept after delivery from the Host store, inline and locked down', () => {
    addSession('sess-a');
    const kept = join(root, 'ag-files', '.sent-images', 'sess-a', 'out-2');
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, 'plot.png'), 'png-bytes');
    const result = resolveSessionAttachment('sess-a', 'outbox', 'out-2', 'plot.png');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.headers['content-type']).toBe('image/png');
    expect(result.headers['content-disposition']).toMatch(/^inline;/);
    expect(result.headers['x-content-type-options']).toBe('nosniff');
    expect(result.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    closeSync(result.fd);
  });

  it('does not serve a kept file whose type is outside the allowlist', () => {
    addSession('sess-a');
    const kept = join(root, 'ag-files', '.sent-images', 'sess-a', 'out-2');
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, 'x.svg'), '<svg/>');
    expect(resolveSessionAttachment('sess-a', 'outbox', 'out-2', 'x.svg')).toEqual({ ok: false, status: 415 });
  });

  it('refuses a link in the Host store', () => {
    addSession('sess-a');
    const kept = join(root, 'ag-files', '.sent-images', 'sess-a', 'out-2');
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(root, 'elsewhere.png'), 'x');
    symlinkSync(join(root, 'elsewhere.png'), join(kept, 'plot.png'));
    expect(resolveSessionAttachment('sess-a', 'outbox', 'out-2', 'plot.png')).toEqual({ ok: false, status: 404 });
  });

  it('still serves an image that waits in the outbox for its delivery', () => {
    const dir = addSession('sess-a');
    put(dir, 'outbox', 'out-3', 'plot.png', 'png-bytes');
    const result = resolveSessionAttachment('sess-a', 'outbox', 'out-3', 'plot.png');
    expect(result.ok).toBe(true);
    if (result.ok) closeSync(result.fd);
  });

  it.each(['../secret.png', '..', 'a/b.png', 'a\\b.png', '%2e%2e'])('rejects the file name %s', (name) => {
    const dir = addSession('sess-a');
    put(dir, 'inbox', 'msg-1', 'ok.png');
    expect(resolveSessionAttachment('sess-a', 'inbox', 'msg-1', name).ok).toBe(false);
  });

  it('rejects a message id that climbs out of the area', () => {
    const dir = addSession('sess-a');
    put(dir, 'inbox', 'msg-1', 'ok.png');
    expect(resolveSessionAttachment('sess-a', 'inbox', '..', 'ok.png')).toEqual({ ok: false, status: 400 });
    expect(resolveSessionAttachment('sess-a', 'inbox', 'msg-1/..', 'ok.png')).toEqual({ ok: false, status: 400 });
  });

  it('rejects an area other than inbox and outbox', () => {
    const dir = addSession('sess-a');
    put(dir, 'workspace', 'msg-1', 'ok.png');
    expect(resolveSessionAttachment('sess-a', 'workspace', 'msg-1', 'ok.png')).toEqual({ ok: false, status: 400 });
  });

  it('refuses a file that is a symlink leaving the message directory', () => {
    const dir = addSession('sess-a');
    const outside = join(root, 'outside.png');
    writeFileSync(outside, 'private');
    mkdirSync(join(dir, 'inbox', 'msg-1'), { recursive: true });
    symlinkSync(outside, join(dir, 'inbox', 'msg-1', 'leak.png'));
    expect(resolveSessionAttachment('sess-a', 'inbox', 'msg-1', 'leak.png')).toEqual({ ok: false, status: 404 });
  });

  it('refuses a message directory or area that is a symlink', () => {
    const dir = addSession('sess-a');
    mkdirSync(join(root, 'elsewhere', 'msg-2'), { recursive: true });
    writeFileSync(join(root, 'elsewhere', 'msg-2', 'x.png'), 'private');
    mkdirSync(join(dir, 'inbox'), { recursive: true });
    symlinkSync(join(root, 'elsewhere', 'msg-2'), join(dir, 'inbox', 'msg-2'));
    expect(resolveSessionAttachment('sess-a', 'inbox', 'msg-2', 'x.png')).toEqual({ ok: false, status: 404 });
    symlinkSync(join(root, 'elsewhere'), join(dir, 'outbox'));
    expect(resolveSessionAttachment('sess-a', 'outbox', 'msg-2', 'x.png')).toEqual({ ok: false, status: 404 });
  });

  it('does not reach another session through this session id', () => {
    const dirA = addSession('sess-a');
    const dirB = addSession('sess-b');
    put(dirB, 'inbox', 'msg-b', 'theirs.png');
    put(dirA, 'inbox', 'msg-a', 'mine.png');
    expect(resolveSessionAttachment('sess-a', 'inbox', 'msg-b', 'theirs.png')).toEqual({ ok: false, status: 404 });
    const own = resolveSessionAttachment('sess-b', 'inbox', 'msg-b', 'theirs.png');
    expect(own.ok).toBe(true);
    if (own.ok) closeSync(own.fd);
  });

  it('answers 404 for an unknown session', () => {
    expect(resolveSessionAttachment('nope', 'inbox', 'msg-1', 'a.png')).toEqual({ ok: false, status: 404 });
  });

  it.each(['page.html', 'vector.svg', 'run.js', 'data.xml', 'noext'])('refuses the type of %s', (name) => {
    const dir = addSession('sess-a');
    put(dir, 'inbox', 'msg-1', name);
    expect(resolveSessionAttachment('sess-a', 'inbox', 'msg-1', name)).toEqual({ ok: false, status: 415 });
  });

  it('closes the descriptor when the client disconnects before the transfer ends', async () => {
    const dir = addSession('sess-a');
    put(dir, 'inbox', 'msg-1', 'big.png', 'x'.repeat(4 * 1024 * 1024));
    const result = resolveSessionAttachment('sess-a', 'inbox', 'msg-1', 'big.png');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const response = new PassThrough({ highWaterMark: 1024 });
    streamAttachment(response, result.fd);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(() => fstatSync(result.fd)).not.toThrow();
    response.destroy();
    await vi.waitFor(() => expect(() => fstatSync(result.fd)).toThrow(/EBADF/));
  });
});
