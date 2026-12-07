import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { acquireHostLock, isHostLockContention, readHostLock } from './host-lock.js';
import type { HostProcessIdentity } from './process-identity.js';

const roots: string[] = [];
const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';

function lockPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-host-lock-'));
  roots.push(root);
  return path.join(root, 'data', 'host-runtime.lock');
}

function identity(seed: number, overrides: Partial<HostProcessIdentity> = {}): HostProcessIdentity {
  const suffix = String(seed).padStart(12, '0');
  return {
    formatVersion: 2,
    installId: INSTALL_ID,
    pid: 300 + seed,
    pidStartedAt: `2026-08-07T03:06:${String(seed).padStart(2, '0')}.000Z`,
    startNonce: `aaaaaaaa-aaaa-4aaa-8aaa-${suffix}`,
    ...overrides,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('host lock', () => {
  it('atomically claims a prewritten owner and releases only that identity', () => {
    const lockDir = lockPath();
    const owner = identity(1);
    const handle = acquireHostLock(lockDir, owner);
    expect(readHostLock(lockDir)).toEqual(owner);
    expect(fs.statSync(lockDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(lockDir, 'owner.json')).mode & 0o777).toBe(0o600);
    expect(handle.release()).toBe(true);
    expect(handle.release()).toBe(false);
    expect(readHostLock(lockDir)).toBeNull();
  });

  it('rejects a live owner without replacing its record', () => {
    const lockDir = lockPath();
    const owner = identity(1);
    const contender = identity(2);
    const first = acquireHostLock(lockDir, owner);
    expect(() => acquireHostLock(lockDir, contender, { matchProcess: () => ({ status: 'running' }) })).toThrow(
      `already running as PID ${owner.pid}`,
    );
    expect(readHostLock(lockDir)).toEqual(owner);
    expect(first.release()).toBe(true);
  });

  it.each(['missing', 'reused'] as const)('isolates and replaces a same-install %s owner', (status) => {
    const lockDir = lockPath();
    const oldOwner = identity(1);
    const nextOwner = identity(2);
    acquireHostLock(lockDir, oldOwner);
    const handle = acquireHostLock(lockDir, nextOwner, {
      matchProcess: () =>
        status === 'missing'
          ? { status: 'missing' }
          : { status: 'reused', actualPidStartedAt: '2026-08-07T03:07:00.000Z' },
    });
    expect(readHostLock(lockDir)).toEqual(nextOwner);
    expect(fs.readdirSync(path.dirname(lockDir)).filter((name) => name.includes('.stale.'))).toEqual([]);
    expect(handle.release()).toBe(true);
  });

  it('fails closed for a different installation before checking its PID', () => {
    const lockDir = lockPath();
    const owner = identity(1, { installId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    acquireHostLock(lockDir, owner);
    const matchProcess = vi.fn(() => ({ status: 'missing' }) as const);
    expect(() => acquireHostLock(lockDir, identity(2), { matchProcess })).toThrow('another installation');
    expect(matchProcess).not.toHaveBeenCalled();
    expect(readHostLock(lockDir)).toEqual(owner);
  });

  it('treats an owner released during process inspection as contention, then allows a fresh acquisition', () => {
    const lockDir = lockPath();
    const first = acquireHostLock(lockDir, identity(1));
    let failure: unknown;
    try {
      acquireHostLock(lockDir, identity(2), {
        matchProcess: () => {
          expect(first.release()).toBe(true);
          return { status: 'missing' };
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(isHostLockContention(failure)).toBe(true);
    expect(readHostLock(lockDir)).toBeNull();
    expect(fs.existsSync(`${lockDir}.reclaim`)).toBe(false);
    const next = acquireHostLock(lockDir, identity(3));
    expect(readHostLock(lockDir)).toEqual(identity(3));
    expect(next.release()).toBe(true);
  });

  it('fails closed for malformed and unverifiable owners', () => {
    const malformedDir = lockPath();
    fs.mkdirSync(malformedDir, { recursive: true });
    fs.writeFileSync(path.join(malformedDir, 'owner.json'), '{broken');
    expect(() => acquireHostLock(malformedDir, identity(2))).toThrow('not valid JSON');

    const unknownDir = lockPath();
    const owner = identity(1);
    acquireHostLock(unknownDir, owner);
    expect(() =>
      acquireHostLock(unknownDir, identity(2), {
        matchProcess: () => ({ status: 'unknown', error: 'ps unavailable' }),
      }),
    ).toThrow('Cannot verify');
    expect(readHostLock(unknownDir)).toEqual(owner);
  });

  it('does not release a lock whose complete owner record changed', () => {
    const lockDir = lockPath();
    const owner = identity(1);
    const handle = acquireHostLock(lockDir, owner);
    const replacement = identity(2);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), `${JSON.stringify(replacement)}\n`);
    expect(handle.release()).toBe(false);
    expect(readHostLock(lockDir)).toEqual(replacement);
  });

  it('reclaims a process-owned reclaim marker only after its process identity is proved stale', () => {
    const lockDir = lockPath();
    const oldOwner = identity(1);
    const deadReclaimer = identity(2);
    const nextOwner = identity(3);
    acquireHostLock(lockDir, oldOwner);
    fs.writeFileSync(`${lockDir}.reclaim`, `${JSON.stringify(deadReclaimer)}\n`, { mode: 0o600 });

    const handle = acquireHostLock(lockDir, nextOwner, {
      matchProcess: (candidate) => {
        if (candidate.startNonce === deadReclaimer.startNonce) return { status: 'missing' };
        if (candidate.startNonce === oldOwner.startNonce) return { status: 'reused', actualPidStartedAt: 'later' };
        return { status: 'running' };
      },
    });

    expect(readHostLock(lockDir)).toEqual(nextOwner);
    expect(fs.existsSync(`${lockDir}.reclaim`)).toBe(false);
    expect(handle.release()).toBe(true);
  });

  it('fails closed when an existing reclaim marker is live, malformed or unverifiable', () => {
    for (const scenario of ['running', 'malformed', 'unknown'] as const) {
      const lockDir = lockPath();
      const owner = identity(1);
      const reclaimer = identity(2);
      acquireHostLock(lockDir, owner);
      fs.writeFileSync(`${lockDir}.reclaim`, scenario === 'malformed' ? '{partial' : `${JSON.stringify(reclaimer)}\n`, {
        mode: 0o600,
      });
      expect(() =>
        acquireHostLock(lockDir, identity(3), {
          matchProcess: (candidate) =>
            candidate.startNonce === reclaimer.startNonce
              ? scenario === 'unknown'
                ? { status: 'unknown', error: 'ps unavailable' }
                : { status: 'running' }
              : { status: 'missing' },
        }),
      ).toThrow('being checked by another starter');
      expect(readHostLock(lockDir)).toEqual(owner);
    }
  });
});

describe('host lock contention classification', () => {
  it('classifies a live owner as contention a caller may wait on', () => {
    const lockDir = lockPath();
    acquireHostLock(lockDir, identity(1), { matchProcess: () => ({ status: 'running' }) });

    let thrown: unknown;
    try {
      acquireHostLock(lockDir, identity(2), { matchProcess: () => ({ status: 'running' }) });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(isHostLockContention(thrown)).toBe(true);
  });

  it('does NOT classify a corrupted owner as contention', () => {
    const lockDir = lockPath();
    acquireHostLock(lockDir, identity(1), { matchProcess: () => ({ status: 'missing' }) });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), 'not json\n');

    let thrown: unknown;
    try {
      acquireHostLock(lockDir, identity(2), { matchProcess: () => ({ status: 'missing' }) });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(isHostLockContention(thrown)).toBe(false);
  });

  it('does NOT classify an unverifiable owner process as contention', () => {
    const lockDir = lockPath();
    acquireHostLock(lockDir, identity(1), { matchProcess: () => ({ status: 'missing' }) });

    let thrown: unknown;
    try {
      acquireHostLock(lockDir, identity(2), {
        matchProcess: () => ({ status: 'unknown', error: 'permission denied' }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(isHostLockContention(thrown)).toBe(false);
  });

  it('rejects a non-Error value', () => {
    expect(isHostLockContention('already running as PID 1')).toBe(false);
    expect(isHostLockContention(undefined)).toBe(false);
  });
});
