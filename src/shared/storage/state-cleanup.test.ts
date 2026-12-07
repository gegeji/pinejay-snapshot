import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CLEANUP_MANIFEST_FORMAT_VERSION,
  executeStateCleanup,
  planStateCleanup,
  type CleanupManifest,
} from './state-cleanup.js';

let root: string;
const passthroughLease = <T>(_key: string, run: () => T): T => run();

function seed(): string {
  const codex = path.join(root, 'data', 'v2-sessions', 'g1', 'sess-1', 'codex');
  fs.mkdirSync(path.join(codex, 'cache'), { recursive: true });
  fs.mkdirSync(path.join(codex, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(codex, 'cache', 'blob.bin'), Buffer.alloc(4096, 1));
  fs.writeFileSync(path.join(codex, 'sessions', 'turn.jsonl'), Buffer.alloc(4096, 2));
  return path.join(codex, 'cache', 'blob.bin');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-cleanup-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('cleanup planning', () => {
  it('proposes only rebuildable categories', () => {
    seed();
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });

    expect(manifest.candidates.every((c) => c.categoryId === 'provider-plugin-cache')).toBe(true);
    expect(manifest.candidates.some((c) => c.relativePath.includes('/sessions/'))).toBe(false);
  });

  it('records bigint identity fields as decimal strings', () => {
    seed();
    const [candidate] = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' }).candidates;

    expect(CLEANUP_MANIFEST_FORMAT_VERSION).toBe(2);
    for (const value of [
      candidate?.device,
      candidate?.inode,
      candidate?.size,
      candidate?.fileType,
      candidate?.mtimeNs,
      candidate?.ctimeNs,
    ]) {
      expect(value).toMatch(/^\d+$/);
    }
  });

  it('hashes the same content to the same value', () => {
    seed();
    const a = planStateCleanup({ checkoutRoot: root, operationId: 'op-1', now: 'T' });
    const b = planStateCleanup({ checkoutRoot: root, operationId: 'op-2', now: 'T' });

    expect(a.manifestHash).toBe(b.manifestHash);
  });

  it('refuses to plan when anything is unclassified', () => {
    seed();
    fs.mkdirSync(path.join(root, 'data', 'brand-new'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'brand-new', 'x.bin'), Buffer.alloc(1024, 3));

    expect(() => planStateCleanup({ checkoutRoot: root, operationId: 'op-1' })).toThrow(/unclassified/);
  });
});

describe('cleanup execution', () => {
  it('refuses an older manifest format and requires a new plan', () => {
    seed();
    const current = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });
    const legacy = { ...current, formatVersion: 1 } as CleanupManifest;

    expect(() =>
      executeStateCleanup({
        checkoutRoot: root,
        manifest: legacy,
        approvedManifestHash: legacy.manifestHash,
        withExclusiveLease: passthroughLease,
      }),
    ).toThrow(/manifest format 1.*plan again/i);
  });

  it('refuses a current manifest with incomplete high-resolution identity', () => {
    seed();
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });
    delete (manifest.candidates[0] as Partial<(typeof manifest.candidates)[number]>).ctimeNs;

    expect(() =>
      executeStateCleanup({
        checkoutRoot: root,
        manifest,
        approvedManifestHash: manifest.manifestHash,
        withExclusiveLease: passthroughLease,
      }),
    ).toThrow(/lacks the current high-resolution file identity/i);
  });

  it('covers nanosecond identity fields with the approved manifest hash', () => {
    seed();
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });
    manifest.candidates[0].mtimeNs = (BigInt(manifest.candidates[0].mtimeNs) + 1n).toString();

    expect(() =>
      executeStateCleanup({
        checkoutRoot: root,
        manifest,
        approvedManifestHash: manifest.manifestHash,
        withExclusiveLease: passthroughLease,
      }),
    ).toThrow(/does not hash to its own recorded value/i);
  });

  it('refuses a hash the operator did not approve', () => {
    seed();
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });

    expect(() =>
      executeStateCleanup({
        checkoutRoot: root,
        manifest,
        approvedManifestHash: 'something-else',
        withExclusiveLease: passthroughLease,
      }),
    ).toThrow(/does not match/);
  });

  it('deletes the approved candidates and nothing else', () => {
    const cachePath = seed();
    const transcript = path.join(root, 'data', 'v2-sessions', 'g1', 'sess-1', 'codex', 'sessions', 'turn.jsonl');
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });

    const outcome = executeStateCleanup({
      checkoutRoot: root,
      manifest,
      approvedManifestHash: manifest.manifestHash,
      withExclusiveLease: passthroughLease,
    });

    expect(outcome.deleted).toBeGreaterThan(0);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(fs.existsSync(transcript)).toBe(true);
  });

  it('refuses an item recreated as a different file since the manifest', () => {
    const cachePath = seed();
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });
    fs.rmSync(cachePath);
    fs.writeFileSync(cachePath, Buffer.alloc(4096, 9));

    const outcome = executeStateCleanup({
      checkoutRoot: root,
      manifest,
      approvedManifestHash: manifest.manifestHash,
      withExclusiveLease: passthroughLease,
    });

    expect(outcome.deleted).toBe(0);
    expect(outcome.refused[0]?.reason).toMatch(/recreated|modified/);
    expect(fs.existsSync(cachePath)).toBe(true);
  });

  it.each(['mtimeNs', 'ctimeNs'] as const)(
    'refuses same-inode replacement when only %s differs within one millisecond',
    (field) => {
      const cachePath = seed();
      const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });
      const realLstat = fs.lstatSync;
      const original = realLstat(cachePath, { bigint: true });
      const millisecond = (original[field] / 1_000_000n) * 1_000_000n;
      const changed = original[field] === millisecond ? millisecond + 1n : millisecond;
      expect(changed).not.toBe(original[field]);
      expect(changed / 1_000_000n).toBe(original[field] / 1_000_000n);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
        const stat = realLstat(target, options as never);
        if (path.resolve(String(target)) !== path.resolve(cachePath) || typeof stat.dev !== 'bigint') return stat;
        return new Proxy(stat, {
          get(value, property) {
            if (property === field) return changed;
            const member = Reflect.get(value, property, value) as unknown;
            return typeof member === 'function' ? member.bind(value) : member;
          },
        });
      }) as typeof fs.lstatSync);

      const outcome = executeStateCleanup({
        checkoutRoot: root,
        manifest,
        approvedManifestHash: manifest.manifestHash,
        withExclusiveLease: passthroughLease,
      });

      expect(outcome).toMatchObject({ deleted: 0, refused: [{ reason: 'modified since the manifest was written' }] });
      expect(fs.existsSync(cachePath)).toBe(true);
    },
  );

  it('records a refusal when the lease cannot be taken, and deletes nothing', () => {
    const cachePath = seed();
    const manifest = planStateCleanup({ checkoutRoot: root, operationId: 'op-1' });

    const outcome = executeStateCleanup({
      checkoutRoot: root,
      manifest,
      approvedManifestHash: manifest.manifestHash,
      withExclusiveLease: () => {
        throw new Error('conflicts with 1 live holder');
      },
    });

    expect(outcome.deleted).toBe(0);
    expect(outcome.refused[0]?.reason).toMatch(/live holder/);
    expect(fs.existsSync(cachePath)).toBe(true);
  });
});
