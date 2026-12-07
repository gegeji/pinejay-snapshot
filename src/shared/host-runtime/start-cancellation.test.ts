import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  beginHostStartCancellation,
  acquireHostStartOwnership,
  clearHostStartCancellation,
  hostStartCancellationPath,
  isHostStartCancelled,
  readBoundHostInstallId,
  readHostStartCancellation,
} from './start-cancellation.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';
const OTHER_INSTALL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const roots: string[] = [];
const workers: ChildProcess[] = [];

async function runConcurrentMutations(
  data: string,
  operations: Array<{ operation: 'begin' | 'clear'; installId: string }>,
): Promise<Array<{ code: number | null; stderr: string }>> {
  const workerPath = fileURLToPath(new URL('./start-cancellation-worker.fixture.ts', import.meta.url));
  const started = operations.map(({ operation, installId }) => {
    const child = spawn(process.execPath, ['--import', 'tsx', workerPath, data, operation, installId], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    workers.push(child);
    let stdout = '';
    let stderr = '';
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', (chunk) => {
        stdout += String(chunk);
        if (stdout.includes('ready\n')) resolve();
      });
      child.stderr!.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (!stdout.includes('ready\n')) reject(new Error(`worker closed before ready: ${code}/${signal}: ${stderr}`));
      });
    });
    const completed = new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stderr }));
    });
    return { child, ready, completed };
  });
  await Promise.all(started.map(({ ready }) => ready));
  for (const { child } of started) child.stdin!.end('go\n');
  return Promise.all(started.map(({ completed }) => completed));
}

function dataDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-start-cancel-'));
  roots.push(root);
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'install-id'), `${INSTALL_ID}\n`);
  return data;
}

afterEach(async () => {
  for (const worker of workers.splice(0)) {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill('SIGKILL');
      await new Promise<void>((resolve) => worker.once('close', () => resolve()));
    }
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Host start cancellation', () => {
  it('binds Host identity to the supervisor environment before lock acquisition', () => {
    const data = dataDir();
    expect(readBoundHostInstallId(data, INSTALL_ID)).toBe(INSTALL_ID);
    fs.writeFileSync(path.join(data, 'install-id'), `${OTHER_INSTALL_ID}\n`);
    expect(() => readBoundHostInstallId(data, INSTALL_ID)).toThrow('changed before Host lock acquisition');
    expect(() => readBoundHostInstallId(data, undefined)).toThrow('NANOCLAW_INSTALL_ID is required');
  });

  it('creates a checkout-wide marker and clears it only as an ordinary file', () => {
    const data = dataDir();
    const marker = beginHostStartCancellation(data, INSTALL_ID);
    expect(marker).toBe(hostStartCancellationPath(data));
    expect(isHostStartCancelled(data)).toBe(true);
    expect(() => beginHostStartCancellation(data, INSTALL_ID)).not.toThrow();
    clearHostStartCancellation(data, INSTALL_ID);
    expect(() => clearHostStartCancellation(data, INSTALL_ID)).not.toThrow();
    expect(isHostStartCancelled(data)).toBe(false);
  });

  it('serializes real concurrent begin, damaged repair and repeated clear operations', async () => {
    const data = dataDir();
    const beginResults = await runConcurrentMutations(
      data,
      Array.from({ length: 6 }, () => ({ operation: 'begin' as const, installId: INSTALL_ID })),
    );
    expect(beginResults).toEqual(Array.from({ length: 6 }, () => ({ code: 0, stderr: '' })));
    expect(readHostStartCancellation(data)).toBe(INSTALL_ID);
    expect(fs.readdirSync(path.dirname(hostStartCancellationPath(data)))).toEqual(['active']);

    fs.writeFileSync(hostStartCancellationPath(data), 'damaged', { mode: 0o600 });
    const repairResults = await runConcurrentMutations(
      data,
      Array.from({ length: 6 }, () => ({ operation: 'begin' as const, installId: INSTALL_ID })),
    );
    expect(repairResults).toEqual(Array.from({ length: 6 }, () => ({ code: 0, stderr: '' })));
    expect(readHostStartCancellation(data)).toBe(INSTALL_ID);
    expect(fs.readdirSync(path.dirname(hostStartCancellationPath(data)))).toEqual(['active']);

    const clearResults = await runConcurrentMutations(
      data,
      Array.from({ length: 6 }, () => ({ operation: 'clear' as const, installId: INSTALL_ID })),
    );
    expect(clearResults).toEqual(Array.from({ length: 6 }, () => ({ code: 0, stderr: '' })));
    expect(isHostStartCancelled(data)).toBe(false);
    expect(fs.readdirSync(path.dirname(hostStartCancellationPath(data)))).toEqual([]);
    expect(fs.readdirSync(data).filter((name) => name.includes('cancellation-mutation.lock'))).toEqual([]);
  }, 20_000);

  it('allows only one of two concurrent different-install cancellation transactions', async () => {
    const data = dataDir();
    const results = await runConcurrentMutations(data, [
      { operation: 'begin', installId: INSTALL_ID },
      { operation: 'begin', installId: OTHER_INSTALL_ID },
    ]);
    expect(results.map(({ code }) => code).sort()).toEqual([0, 1]);
    expect([INSTALL_ID, OTHER_INSTALL_ID]).toContain(readHostStartCancellation(data));
    expect(fs.readdirSync(path.dirname(hostStartCancellationPath(data)))).toEqual(['active']);
  }, 20_000);

  it('reclaims a crashed marker mutation owner without leaving lock or temporary residue', () => {
    const data = dataDir();
    const lockDir = path.join(data, 'host-start-cancellation-mutation.lock');
    fs.mkdirSync(lockDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(lockDir, 'owner.json'),
      `${JSON.stringify({
        formatVersion: 2,
        installId: '00000000-0000-0000-0000-000000000001',
        pid: 2_147_483_646,
        pidStartedAt: '2026-08-08T00:00:00.000Z',
        startNonce: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      })}\n`,
      { mode: 0o600 },
    );

    expect(beginHostStartCancellation(data, INSTALL_ID)).toBe(hostStartCancellationPath(data));
    expect(readHostStartCancellation(data)).toBe(INSTALL_ID);
    expect(fs.readdirSync(data).filter((name) => name.includes('cancellation-mutation.lock'))).toEqual([]);
    expect(fs.readdirSync(path.dirname(hostStartCancellationPath(data)))).toEqual(['active']);
  });

  it('blocks every Host in the checkout when A cleanup races with replacement B', () => {
    const data = dataDir();
    beginHostStartCancellation(data, INSTALL_ID);
    fs.writeFileSync(path.join(data, 'install-id'), `${OTHER_INSTALL_ID}\n`);
    expect(isHostStartCancelled(data)).toBe(true);
    expect(readBoundHostInstallId(data, OTHER_INSTALL_ID)).toBe(OTHER_INSTALL_ID);
    expect(() => beginHostStartCancellation(data, OTHER_INSTALL_ID)).toThrow('another failed-start transaction');
  });

  it('does not treat an ordinary marker-read error with the conflict text as an ownership conflict', () => {
    const data = dataDir();
    const marker = beginHostStartCancellation(data, INSTALL_ID);
    const originalOpen = fs.openSync;
    let failedMarkerRead = false;
    const open = vi.spyOn(fs, 'openSync').mockImplementation((target, ...args) => {
      if (target === marker && !failedMarkerRead) {
        failedMarkerRead = true;
        throw new Error('Host start cancellation marker belongs to another failed-start transaction');
      }
      return originalOpen(target, ...args);
    });
    try {
      expect(beginHostStartCancellation(data, OTHER_INSTALL_ID)).toBe(marker);
    } finally {
      open.mockRestore();
    }
    expect(readHostStartCancellation(data)).toBe(OTHER_INSTALL_ID);
  });

  it('treats a symlink marker as cancellation without following or deleting it', () => {
    const data = dataDir();
    const marker = hostStartCancellationPath(data);
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.symlinkSync(path.join(data, 'install-id'), marker);
    expect(isHostStartCancelled(data)).toBe(true);
    expect(() => clearHostStartCancellation(data, INSTALL_ID)).toThrow('not one ordinary file');
    expect(fs.lstatSync(marker).isSymbolicLink()).toBe(true);
  });

  it('repairs a symlink marker without changing its target', () => {
    const data = dataDir();
    const marker = hostStartCancellationPath(data);
    const target = path.join(data, 'install-id');
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.symlinkSync(target, marker);

    beginHostStartCancellation(data, INSTALL_ID);

    expect(fs.lstatSync(marker).isFile()).toBe(true);
    expect(fs.lstatSync(marker).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe(`${INSTALL_ID}\n`);
    expect(readHostStartCancellation(data)).toBe(INSTALL_ID);
  });

  it('atomically replaces a hardlinked marker without changing the other link', () => {
    const data = dataDir();
    const marker = hostStartCancellationPath(data);
    const external = path.join(data, 'external-marker-link');
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.writeFileSync(external, 'damaged-external-content', { mode: 0o600 });
    fs.linkSync(external, marker);

    beginHostStartCancellation(data, INSTALL_ID);

    expect(fs.readFileSync(external, 'utf8')).toBe('damaged-external-content');
    expect(fs.lstatSync(external).nlink).toBe(1);
    expect(fs.lstatSync(marker).nlink).toBe(1);
    expect(readHostStartCancellation(data)).toBe(INSTALL_ID);
    expect(fs.readdirSync(path.dirname(marker)).filter((name) => name.startsWith('.active.'))).toEqual([]);
  });

  it('keeps a directory-shaped marker continuously cancelled instead of creating an absence window', () => {
    const data = dataDir();
    const marker = hostStartCancellationPath(data);
    fs.mkdirSync(marker, { recursive: true, mode: 0o700 });

    expect(isHostStartCancelled(data)).toBe(true);
    expect(() => beginHostStartCancellation(data, INSTALL_ID)).toThrow('cannot be repaired atomically');
    expect(fs.lstatSync(marker).isDirectory()).toBe(true);
    expect(isHostStartCancelled(data)).toBe(true);
  });

  it('treats marker observation I/O errors as cancellation', () => {
    const data = dataDir();
    const error = Object.assign(new Error('I/O failure'), { code: 'EIO' });
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementationOnce(() => {
      throw error;
    });
    try {
      expect(isHostStartCancelled(data)).toBe(true);
    } finally {
      lstat.mockRestore();
    }
  });

  it('fails Host admission closed for an existing cancellation namespace with unsafe permissions or type', () => {
    const data = dataDir();
    const directory = path.dirname(hostStartCancellationPath(data));
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.chmodSync(directory, 0o777);
    expect(isHostStartCancelled(data)).toBe(true);
    expect(() => beginHostStartCancellation(data, INSTALL_ID)).toThrow('must not be accessible');

    fs.rmSync(directory, { recursive: true });
    const target = path.join(data, 'cancellation-target');
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, directory);
    expect(isHostStartCancelled(data)).toBe(true);
  });

  it('repairs a damaged marker only through an explicitly bound cancellation transaction', () => {
    const data = dataDir();
    const marker = hostStartCancellationPath(data);
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.writeFileSync(marker, 'partial', { mode: 0o600 });

    expect(isHostStartCancelled(data)).toBe(true);
    expect(beginHostStartCancellation(data, INSTALL_ID)).toBe(marker);
    expect(readHostStartCancellation(data)).toBe(INSTALL_ID);
    clearHostStartCancellation(data, INSTALL_ID);
    expect(isHostStartCancelled(data)).toBe(false);
  });

  it('never publishes a partial cancellation marker when the complete temporary write is short', () => {
    const data = dataDir();
    const write = vi.spyOn(fs, 'writeSync').mockReturnValueOnce(3);
    try {
      expect(() => beginHostStartCancellation(data, INSTALL_ID)).toThrow('short write');
      expect(fs.existsSync(hostStartCancellationPath(data))).toBe(false);
      expect(fs.readdirSync(path.dirname(hostStartCancellationPath(data)))).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  it('uses the real Host lock-admission path to exit successfully on a damaged marker', () => {
    const data = dataDir();
    const marker = hostStartCancellationPath(data);
    const lockDir = path.join(data, 'host-runtime.lock');
    fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
    fs.writeFileSync(marker, '', { mode: 0o600 });

    expect(acquireHostStartOwnership(data, lockDir, INSTALL_ID)).toEqual({
      cancelled: true,
      stage: 'before-install-binding',
    });
    expect(fs.existsSync(lockDir)).toBe(false);
  });
});
