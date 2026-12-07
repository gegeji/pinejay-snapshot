import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { afterEach, describe, expect, it } from 'vitest';

import { parseEnvContent } from '../../src/shared/env.js';
import {
  envFileContainsAnyKey,
  MaintenanceFileTransaction,
  parseEnvFileValues,
  setEnvValues,
} from './maintenance-file-transaction.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-file-transaction-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data'));
  fs.mkdirSync(path.join(root, 'src'));
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('maintenance file transaction', () => {
  it('checks authority before and after a write and can restore the exact snapshot', () => {
    const root = makeRoot();
    const target = path.join(root, 'src/example.ts');
    fs.writeFileSync(target, 'before\n', { mode: 0o640 });
    let checks = 0;
    const transaction = new MaintenanceFileTransaction(
      root,
      'test-write',
      ['src/example.ts'],
      new Date('2026-08-08T01:02:03.000Z'),
      () => {
        checks += 1;
      },
    );
    transaction.write('src/example.ts', 'after\n');
    expect(fs.readFileSync(target, 'utf8')).toBe('after\n');
    transaction.restore();
    expect(fs.readFileSync(target, 'utf8')).toBe('before\n');
    expect(fs.statSync(target).mode & 0o777).toBe(0o640);
    expect(checks).toBeGreaterThan(10);
  });

  it('rejects hard-linked snapshot and replacement targets without modifying the other link', () => {
    const root = makeRoot();
    const outside = path.join(root, 'outside.ts');
    const target = path.join(root, 'src/example.ts');
    fs.writeFileSync(outside, 'DO-NOT-CHANGE\n');
    fs.linkSync(outside, target);

    expect(() => new MaintenanceFileTransaction(root, 'test-hardlink', ['src/example.ts'])).toThrow(/hard-linked/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('DO-NOT-CHANGE\n');
  });

  it('re-checks a target after authority validation before replacing it', () => {
    const root = makeRoot();
    const outside = path.join(root, 'outside.ts');
    const target = path.join(root, 'src/example.ts');
    fs.writeFileSync(outside, 'DO-NOT-CHANGE\n');
    fs.writeFileSync(target, 'before\n');
    let armed = false;
    const transaction = new MaintenanceFileTransaction(root, 'test-swap', ['src/example.ts'], new Date(), () => {
      if (armed) {
        armed = false;
        fs.unlinkSync(target);
        fs.symlinkSync(outside, target);
      }
    });
    armed = true;

    expect(() => transaction.write('src/example.ts', 'after\n')).toThrow(/symbolic-link/);
    expect(fs.readFileSync(outside, 'utf8')).toBe('DO-NOT-CHANGE\n');
  });

  it('rejects a replaced parent directory before a transaction write can escape the project tree', () => {
    const root = makeRoot();
    const target = path.join(root, 'src/example.ts');
    fs.writeFileSync(target, 'before\n');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-file-transaction-outside-'));
    roots.push(outside);
    let armed = false;
    const transaction = new MaintenanceFileTransaction(root, 'test-parent-swap', ['src/example.ts'], new Date(), () => {
      if (armed) {
        armed = false;
        fs.renameSync(path.join(root, 'src'), path.join(root, 'src-original'));
        fs.symlinkSync(outside, path.join(root, 'src'));
      }
    });
    armed = true;

    expect(() => transaction.write('src/example.ts', 'after\n')).toThrow(/symbolic-link.*parent/);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'src-original/example.ts'), 'utf8')).toBe('before\n');
  });

  it('rejects a replaced parent directory before a transaction removal can delete outside the project', () => {
    const root = makeRoot();
    fs.mkdirSync(path.join(root, 'setup'));
    fs.writeFileSync(path.join(root, 'setup/groups.ts'), 'retired\n');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-file-transaction-remove-outside-'));
    roots.push(outside);
    fs.writeFileSync(path.join(outside, 'groups.ts'), 'DO-NOT-DELETE\n');
    let armed = false;
    const transaction = new MaintenanceFileTransaction(
      root,
      'test-remove-parent-swap',
      ['setup/groups.ts'],
      new Date(),
      () => {
        if (armed) {
          armed = false;
          fs.renameSync(path.join(root, 'setup'), path.join(root, 'setup-original'));
          fs.symlinkSync(outside, path.join(root, 'setup'));
        }
      },
    );
    armed = true;

    expect(() => transaction.remove('setup/groups.ts')).toThrow(/symbolic-link.*parent/);
    expect(fs.readFileSync(path.join(outside, 'groups.ts'), 'utf8')).toBe('DO-NOT-DELETE\n');
    expect(fs.readFileSync(path.join(root, 'setup-original/groups.ts'), 'utf8')).toBe('retired\n');
  });

  it('does not create transaction files outside the project during real parent-directory replacement', async () => {
    const root = makeRoot();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-file-transaction-race-outside-'));
    roots.push(outside);
    fs.writeFileSync(path.join(root, 'src/example.ts'), 'before\n');
    const transaction = new MaintenanceFileTransaction(root, 'test-real-parent-race', ['src/example.ts']);
    const signal = new SharedArrayBuffer(8);
    const state = new Int32Array(signal);
    const worker = new Worker(
      String.raw`
        const fs = require('node:fs');
        const path = require('node:path');
        const { workerData } = require('node:worker_threads');
        const state = new Int32Array(workerData.signal);
        const source = path.join(workerData.root, 'src');
        const saved = path.join(workerData.root, 'src-saved');
        while (Atomics.load(state, 0) === 0) {
          try {
            fs.renameSync(source, saved);
            fs.symlinkSync(workerData.outside, source);
            Atomics.add(state, 1, 1);
            fs.unlinkSync(source);
            fs.renameSync(saved, source);
          } catch {}
        }
      `,
      { eval: true, workerData: { root, outside, signal } },
    );

    try {
      while (Atomics.load(state, 1) < 10) Atomics.wait(state, 1, Atomics.load(state, 1), 1);
      for (let attempt = 0; attempt < 300; attempt += 1) {
        try {
          transaction.write('src/example.ts', `transaction-${attempt}\n`);
        } catch {}
      }
    } finally {
      Atomics.store(state, 0, 1);
      await worker.terminate();
    }

    const source = path.join(root, 'src');
    const saved = path.join(root, 'src-saved');
    try {
      if (fs.lstatSync(source).isSymbolicLink()) fs.unlinkSync(source);
    } catch {}
    if (fs.existsSync(saved) && !fs.existsSync(source)) fs.renameSync(saved, source);
    expect(Atomics.load(state, 1)).toBeGreaterThan(0);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('refuses to overwrite a target edited after its last verified transaction state', () => {
    const root = makeRoot();
    const target = path.join(root, 'src/example.ts');
    fs.writeFileSync(target, 'before\n');
    const transaction = new MaintenanceFileTransaction(root, 'test-concurrent-write', ['src/example.ts']);
    fs.writeFileSync(target, 'user-new-content\n');

    expect(() => transaction.write('src/example.ts', 'transaction-content\n')).toThrow(/changed outside/);
    expect(fs.readFileSync(target, 'utf8')).toBe('user-new-content\n');
  });

  it('refuses to roll back over a file edited after the transaction write', () => {
    const root = makeRoot();
    const target = path.join(root, 'src/example.ts');
    fs.writeFileSync(target, 'before\n');
    const transaction = new MaintenanceFileTransaction(root, 'test-concurrent-restore', ['src/example.ts']);
    transaction.write('src/example.ts', 'transaction-content\n');
    fs.writeFileSync(target, 'user-new-content\n');

    expect(() => transaction.restore()).toThrow(/changed outside/);
    expect(fs.readFileSync(target, 'utf8')).toBe('user-new-content\n');
  });

  it('refuses to delete a file created after an absent target was snapshotted', () => {
    const root = makeRoot();
    const target = path.join(root, 'src/new-file.ts');
    const transaction = new MaintenanceFileTransaction(root, 'test-concurrent-create', ['src/new-file.ts']);
    fs.writeFileSync(target, 'user-created-content\n');

    expect(() => transaction.restore()).toThrow(/changed outside/);
    expect(fs.readFileSync(target, 'utf8')).toBe('user-created-content\n');
  });

  it('rejects a same-content inode replacement', () => {
    const root = makeRoot();
    const target = path.join(root, 'package.json');
    fs.writeFileSync(target, '{"dependencies":{}}\n');
    const transaction = new MaintenanceFileTransaction(root, 'test-same-content-replacement', ['package.json']);
    const replacement = path.join(root, 'replacement.json');
    fs.writeFileSync(replacement, '{"dependencies":{}}\n');
    fs.renameSync(replacement, target);

    expect(() => transaction.verify('package.json')).toThrow(/changed outside/);
  });

  it('rejects a permissions-only change', () => {
    const root = makeRoot();
    const target = path.join(root, 'package.json');
    fs.writeFileSync(target, '{"dependencies":{}}\n', { mode: 0o600 });
    const transaction = new MaintenanceFileTransaction(root, 'test-mode-change', ['package.json']);
    fs.chmodSync(target, 0o644);

    expect(() => transaction.verify('package.json')).toThrow(/changed outside/);
  });

  it('rejects a same-content inode replacement before rollback', () => {
    const root = makeRoot();
    const target = path.join(root, 'package.json');
    fs.writeFileSync(target, '{"dependencies":{}}\n');
    const transaction = new MaintenanceFileTransaction(root, 'test-rollback-replacement', ['package.json']);
    transaction.write('package.json', '{"dependencies":{"owned":"1.0.0"}}\n');
    const replacement = path.join(root, 'replacement.json');
    fs.writeFileSync(replacement, '{"dependencies":{"owned":"1.0.0"}}\n');
    fs.renameSync(replacement, target);

    expect(() => transaction.restore()).toThrow(/changed outside/);
  });

  it('verifies every cooperating transaction before completing any transaction', () => {
    const root = makeRoot();
    fs.writeFileSync(path.join(root, 'src/checkout.ts'), 'before checkout\n');
    fs.writeFileSync(path.join(root, 'src/package.js'), 'before package\n');
    const checkout = new MaintenanceFileTransaction(root, 'test-complete-checkout', ['src/checkout.ts']);
    const installedPackage = new MaintenanceFileTransaction(root, 'test-complete-package', ['src/package.js']);
    checkout.write('src/checkout.ts', 'after checkout\n');
    installedPackage.write('src/package.js', 'after package\n');
    fs.writeFileSync(path.join(root, 'src/package.js'), 'outside package edit\n');

    expect(() => MaintenanceFileTransaction.completeAll([checkout, installedPackage])).toThrow(/changed outside/);
    checkout.restore();
    expect(fs.readFileSync(path.join(root, 'src/checkout.ts'), 'utf8')).toBe('before checkout\n');
  });

  it('uses runtime-equivalent parsing when replacing or detecting indented env assignments', () => {
    const source = '  SLACK_BOT_TOKEN = "secret"\n\tSLACK_SIGNING_SECRET=signing\nKEEP=value\n';
    expect(parseEnvFileValues(source)).toEqual(parseEnvContent(source));
    expect(envFileContainsAnyKey(source, ['SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET'])).toBe(true);
    expect(setEnvValues(source, { SLACK_BOT_TOKEN: null, SLACK_SIGNING_SECRET: null })).toBe('KEEP=value\n');
  });
});
