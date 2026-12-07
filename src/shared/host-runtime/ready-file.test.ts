import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostProcessIdentity } from './process-identity.js';
import { isHostReadyRecord, publishHostReady, readHostReady, removeHostReadyIfOwned } from './ready-file.js';

const roots: string[] = [];
const identity: HostProcessIdentity = {
  formatVersion: 2,
  installId: '718112d3-78ab-4f5e-8d1a-138d2f5615f0',
  pid: 321,
  pidStartedAt: '2026-08-07T03:06:34.000Z',
  startNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

function readyPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-host-ready-'));
  roots.push(root);
  return path.join(root, 'data', 'host-ready.json');
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('host ready file', () => {
  it('publishes one complete private record atomically', () => {
    const filePath = readyPath();
    const record = publishHostReady(filePath, identity, {
      readyAt: '2026-08-07T04:00:00.000Z',
      runtimeBoardEnabled: false,
    });
    expect(readHostReady(filePath)).toEqual(record);
    expect(record).toEqual({
      ...identity,
      readyAt: '2026-08-07T04:00:00.000Z',
      runtimeBoardEnabled: false,
    });
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(filePath))).toEqual(['host-ready.json']);
  });

  it.each([
    ['pid', { pid: 999 }],
    ['install id', { installId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
    ['OS start time', { pidStartedAt: '2026-08-07T03:06:35.000Z' }],
    ['start nonce', { startNonce: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
  ])('does not remove a record when the %s differs', (_name, change) => {
    const filePath = readyPath();
    publishHostReady(filePath, identity, { runtimeBoardEnabled: true });
    expect(removeHostReadyIfOwned(filePath, { ...identity, ...change })).toBe(false);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('removes only the complete identity that published the record', () => {
    const filePath = readyPath();
    publishHostReady(filePath, identity, { runtimeBoardEnabled: true });
    expect(removeHostReadyIfOwned(filePath, identity)).toBe(true);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('leaves malformed state in place but surfaces a real read failure', () => {
    const filePath = readyPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{broken');
    expect(removeHostReadyIfOwned(filePath, identity)).toBe(false);
    expect(fs.existsSync(filePath)).toBe(true);

    const readError = Object.assign(new Error('ready file I/O failed'), { code: 'EIO' });
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw readError;
    });
    expect(() => removeHostReadyIfOwned(filePath, identity)).toThrow(readError);
  });

  it('rejects incomplete and malformed records', () => {
    const ready = { ...identity, readyAt: '2026-08-07T04:00:00.000Z', runtimeBoardEnabled: true };
    expect(isHostReadyRecord(ready)).toBe(true);
    expect(isHostReadyRecord({ ...ready, formatVersion: 1 })).toBe(false);
    expect(isHostReadyRecord({ ...ready, readyAt: 'not-a-date' })).toBe(false);
    expect(isHostReadyRecord({ ...ready, runtimeBoardEnabled: 'yes' })).toBe(false);
  });
});
