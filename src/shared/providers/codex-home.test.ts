import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { removeLegacySessionCodexLogins } from './codex-home.js';

describe('legacy session Codex login copies', () => {
  let root: string;
  let sessions: string;

  const write = (file: string, content = 'placeholder'): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-login-sweep-'));
    sessions = path.join(root, 'v2-sessions');
    fs.mkdirSync(sessions);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('removes every session codex/auth.json, file or link, and keeps everything else in the session folders', () => {
    const copy = write(path.join(sessions, 'ag-1', 'sess-a', 'codex', 'auth.json'));
    const config = write(path.join(sessions, 'ag-1', 'sess-a', 'codex', 'config.toml'));
    const elsewhere = write(path.join(sessions, 'ag-1', 'sess-a', 'notes', 'auth.json'));
    const shared = write(path.join(sessions, 'ag-1', '.claude-shared', 'settings.json'));
    const link = path.join(sessions, 'ag-2', 'sess-b', 'codex', 'auth.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync('/home/node/.codex-auth/auth.json', link);
    fs.mkdirSync(path.join(sessions, 'ag-2', 'sess-c'), { recursive: true });

    expect(removeLegacySessionCodexLogins(sessions)).toEqual({ removed: 2, skipped: 0, failed: 0 });

    expect(fs.lstatSync(copy, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    for (const file of [config, elsewhere, shared]) expect(fs.readFileSync(file, 'utf8')).toBe('placeholder');
  });

  it('leaves the Host login alone when a session codex folder is a link to a directory outside the session', () => {
    const hostLogin = write(path.join(root, 'codex-auth', 'auth.json'), 'host-login');
    fs.mkdirSync(path.join(sessions, 'ag-1', 'sess-a'), { recursive: true });
    fs.symlinkSync('../../../codex-auth', path.join(sessions, 'ag-1', 'sess-a', 'codex'));

    expect(removeLegacySessionCodexLogins(sessions)).toEqual({ removed: 0, skipped: 1, failed: 0 });
    expect(fs.readFileSync(hostLogin, 'utf8')).toBe('host-login');
  });

  it('skips a session codex folder that links to another folder inside the same session', () => {
    const inner = write(path.join(sessions, 'ag-1', 'sess-a', 'work', 'auth.json'), 'agent-file');
    fs.symlinkSync('work', path.join(sessions, 'ag-1', 'sess-a', 'codex'));

    expect(removeLegacySessionCodexLogins(sessions)).toEqual({ removed: 0, skipped: 1, failed: 0 });
    expect(fs.readFileSync(inner, 'utf8')).toBe('agent-file');
  });

  it('removes only the link when auth.json links to a file outside the session', () => {
    const hostLogin = write(path.join(root, 'codex-auth', 'auth.json'), 'host-login');
    const link = path.join(sessions, 'ag-1', 'sess-a', 'codex', 'auth.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(hostLogin, link);

    expect(removeLegacySessionCodexLogins(sessions)).toEqual({ removed: 1, skipped: 0, failed: 0 });
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(hostLogin, 'utf8')).toBe('host-login');
  });

  it('skips an auth.json that is a directory', () => {
    const nested = write(path.join(sessions, 'ag-1', 'sess-a', 'codex', 'auth.json', 'inner.txt'));

    expect(removeLegacySessionCodexLogins(sessions)).toEqual({ removed: 0, skipped: 1, failed: 0 });
    expect(fs.existsSync(nested)).toBe(true);
  });

  it('does not enter a session or group folder that is a link', () => {
    const outsideSession = write(path.join(root, 'elsewhere', 'sess-x', 'codex', 'auth.json'), 'outside');
    const outsideGroup = write(path.join(root, 'other-group', 'sess-y', 'codex', 'auth.json'), 'outside');
    fs.mkdirSync(path.join(sessions, 'ag-1'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere', 'sess-x'), path.join(sessions, 'ag-1', 'sess-link'));
    fs.symlinkSync(path.join(root, 'other-group'), path.join(sessions, 'ag-link'));

    expect(removeLegacySessionCodexLogins(sessions)).toEqual({ removed: 0, skipped: 2, failed: 0 });
    expect(fs.readFileSync(outsideSession, 'utf8')).toBe('outside');
    expect(fs.readFileSync(outsideGroup, 'utf8')).toBe('outside');
  });

  it('reports nothing for a missing sessions folder', () => {
    expect(removeLegacySessionCodexLogins(path.join(root, 'missing'))).toEqual({ removed: 0, skipped: 0, failed: 0 });
  });
});
