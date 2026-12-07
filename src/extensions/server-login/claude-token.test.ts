import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureSetupToken, deliverClaudeToken, serveClaudeToken } from './claude-token.js';
import { startLoginChild } from './children.js';

const token = `sk-ant-oat01-${'a'.repeat(96)}`;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function fixture(save: (token: string) => void) {
  const dir = await mkdtemp(path.join('/tmp', 'nc-token-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  cleanup.push(await serveClaudeToken(dir, save));
  return dir;
}

describe('private Claude credential delivery', () => {
  it('delivers only through a private socket and retries saving without rerunning authorization', async () => {
    const save = vi.fn().mockImplementationOnce(() => {
      throw new Error(`disk error ${token}`);
    });
    const dir = await fixture(save);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(dir, 'credential.sock'))).mode & 0o777).toBe(0o600);
    await expect(deliverClaudeToken(dir, token)).rejects.toThrow('login_token_save_failed');
    await expect(deliverClaudeToken(dir, token)).resolves.toBeUndefined();
    expect(save.mock.calls).toEqual([[token], [token]]);
  });

  it('rejects invalid and oversized input before the credential store', async () => {
    const save = vi.fn();
    const dir = await fixture(save);
    await expect(deliverClaudeToken(dir, 'not-a-token')).rejects.toThrow('login_token_invalid');
    await new Promise<void>((resolve) => {
      const client = net.connect(path.join(dir, 'credential.sock'));
      client.on('error', () => undefined);
      client.on('close', () => resolve());
      client.on('connect', () => client.end('a'.repeat(1000)));
    });
    expect(save).not.toHaveBeenCalled();
  });

  it('fails safely when the private receiver is absent or drops the connection', async () => {
    const dir = await mkdtemp('/tmp/nc-drop-');
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    await expect(deliverClaudeToken(dir, token)).rejects.toThrow('login_token_save_failed');
    const server = net.createServer((client) => client.destroy());
    await new Promise<void>((resolve) => server.listen(path.join(dir, 'credential.sock'), resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    await expect(deliverClaudeToken(dir, token)).rejects.toThrow('login_token_save_failed');
  });

  it('parses split ANSI output after successful CLI exit, without forwarding raw output', async () => {
    const result = await captureSetupToken(() =>
      spawn(process.execPath, [
        '-e',
        `process.stdout.write('\\x1b[32m' + ${JSON.stringify(token.slice(0, 24))}); setTimeout(()=>{process.stdout.write(${JSON.stringify(token.slice(24))}+'\\x1b[0m\\n');},20);`,
      ]),
    );
    expect(result).toBe(token);
  });

  it.each([
    [1, token],
    [0, 'no token'],
    [0, `${token}\nsk-ant-oat01-${'b'.repeat(96)}`],
    [0, 'sk-ant-oat01-short'],
    [0, 'a'.repeat(1024 * 1024 + 1)],
  ])('rejects exit %s or ambiguous/incomplete output', async (code, output) => {
    await expect(
      captureSetupToken(() => {
        const child = spawn(process.execPath, [
          '-e',
          'process.stdin.on("data",d=>process.stdout.write(d));process.stdin.on("end",()=>process.exitCode=Number(process.argv[1]));',
          String(code),
        ]);
        child.stdin.end(output);
        return child;
      }),
    ).rejects.toThrow('login_cli_failed');
  });
});

describe('operator window lifecycle', () => {
  it.each([false, true])('only essential=%s process exit ends the desktop', async (essential) => {
    const stop = vi.fn(async () => undefined);
    const child = startLoginChild([], stop, process.execPath, ['-e', 'process.exit(0)'], process.env, essential);
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
    expect(stop).toHaveBeenCalledTimes(essential ? 1 : 0);
  });
  it('a missing browser executable still fails startup', async () => {
    const stop = vi.fn(async () => undefined);
    const child = startLoginChild([], stop, '/does-not-exist', [], process.env, false);
    await new Promise<void>((resolve) => child.once('close', () => resolve()));
    expect(stop).toHaveBeenCalledOnce();
  });
});
