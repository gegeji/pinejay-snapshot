import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDebugSession, debugCommand, debugOrigin, readDebugCredential } from './debug-client.js';

function active() {
  const id = 'a'.repeat(48);
  const base = `/api/server-login/view/${id}/`;
  return {
    id,
    purpose: 'claude',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    viewerUrl: `${base}vnc.html?autoconnect=true&reconnect=true&reconnect_delay=2000&resize=scale&path=${encodeURIComponent(`${base}websockify`)}`,
  };
}

const CHILD_EXIT_GUARD_MS = 20_000;
const TEST_TIMEOUT_MS = CHILD_EXIT_GUARD_MS + 10_000;

describe('local login diagnostics boundary', () => {
  it(
    'closes an early EOF without keeping a viewer, polling or private artifacts',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const requests: string[] = [];
      const authorizations: (string | undefined)[] = [];
      const session = active();
      const secret = `npa_${'f'.repeat(43)}`;
      const server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url?.split('?')[0]}`);
        authorizations.push(req.headers.authorization);
        if (req.url === '/api/server-login') res.end(JSON.stringify({ session }));
        else {
          res.setHeader('content-type', 'text/html');
          res.end('<html class="noVNC_connected"><canvas width="100" height="100"></canvas></html>');
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const folder = await mkdtemp(path.join(tmpdir(), 'login-debug-test-'));
      const credentialFile = path.join(folder, 'credential');
      await writeFile(credentialFile, `${secret}\n`, { mode: 0o600 });
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          'src/extensions/server-login/debug-client.ts',
          '--port',
          String((server.address() as { port: number }).port),
          '--credential-file',
          credentialFile,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, TMPDIR: folder },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let killed = false;
      let error = '';
      child.stdout.resume();
      child.stderr.on('data', (data) => {
        error += data;
      });
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGTERM');
      }, CHILD_EXIT_GUARD_MS);
      try {
        child.stdin.end();
        expect(await exited).toBe(0);
        expect(killed).toBe(false);
        expect(error).toBe('');
        expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
        expect(requests).not.toContain('GET /runtime/server-login');
        expect(authorizations.every((value) => value === `Bearer ${secret}`)).toBe(true);
        expect((await readdir(folder)).filter((name) => name.startsWith('nanoclaw-login-debug-'))).toEqual([]);
      } finally {
        clearTimeout(timer);
        child.kill('SIGTERM');
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(folder, { recursive: true, force: true });
      }
    },
  );

  it('needs an agent credential from a file', async () => {
    await expect(readDebugCredential(undefined)).rejects.toThrow('login_debug_auth');
    const folder = await mkdtemp(path.join(tmpdir(), 'login-debug-credential-'));
    try {
      const file = path.join(folder, 'credential');
      await writeFile(file, 'not-a-credential');
      await expect(readDebugCredential(file)).rejects.toThrow('login_debug_auth');
      await writeFile(file, `npa_${'a'.repeat(43)}\n`);
      await expect(readDebugCredential(file)).resolves.toBe(`npa_${'a'.repeat(43)}`);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('does not accept public, wildcard or credential-bearing origins', () => {
    expect(debugOrigin('13010')).toBe('http://127.0.0.1:13010');
    for (const port of ['0', '65536', '443', '0.0.0.0:13010', 'https://example.com', 'user:secret@host', '13010/path'])
      expect(() => debugOrigin(port)).toThrow('login_debug_port');
  });

  it('fails closed for an expired or replacement remote session', () => {
    const s = active();
    expect(checkDebugSession(s, s.id)).toEqual(s);
    for (const value of [
      null,
      { ...s, id: 'b'.repeat(48) },
      { ...s, expiresAt: 'invalid' },
      { ...s, expiresAt: new Date(Date.now() - 1).toISOString() },
    ])
      expect(() => checkDebugSession(value, s.id)).toThrow('login_debug_session_ended');
  });

  it('rejects viewer redirects and cross-session WebSocket paths', () => {
    const s = active();
    for (const viewerUrl of [
      'https://evil.test/',
      '//evil.test/',
      s.viewerUrl + '&host=evil.test',
      s.viewerUrl.replace(encodeURIComponent(`/api/server-login/view/${s.id}/websockify`), 'ws%3A%2F%2Fevil.test'),
    ])
      expect(() => checkDebugSession({ ...s, viewerUrl })).toThrow('login_debug_viewer');
  });

  it('defaults to observation and requires explicit interaction mode', () => {
    expect(debugCommand('capture', false)).toEqual({ action: 'capture' });
    expect(debugCommand('detach', false)).toEqual({ action: 'detach' });
    for (const command of ['click 5 20', 'key Enter', 'key Control+Shift+J'])
      expect(() => debugCommand(command, false)).toThrow('login_debug_read_only');
    expect(debugCommand('key Control+Shift+J', true)).toEqual({ action: 'key', key: 'Control+Shift+J' });
  });

  it('offers no lifecycle mutation, arbitrary text, clipboard or evaluation commands', () => {
    for (const command of [
      'start',
      'stop',
      'restart',
      'save-x',
      'eval process.exit()',
      'type password',
      'key Control+v',
      'key Control+l',
      'click -1 4',
      'click 99999 4',
    ])
      expect(() => debugCommand(command, true)).toThrow('login_debug_command');
  });
});
