import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  parseWhatsAppAuthArgs,
  persistAndVerifyWhatsAppCredentials,
  preparePrivateWhatsAppState,
  readPersistedWhatsAppCredentials,
  removePrivatePairingCode,
  writePrivatePairingCode,
} from './whatsapp-auth-contract.js';
import {
  runWhatsAppAuth,
  type WhatsAppAuthDependencies,
  type WhatsAppAuthSocket,
  type WhatsAppConnectionUpdate,
} from './whatsapp-auth.js';

const roots: string[] = [];
const testAuthority = { assertOwned: (): void => undefined };

function makeCredentialsPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-whatsapp-auth-'));
  roots.push(root);
  return path.join(root, 'creds.json');
}

function validCredentials(): string {
  return `${JSON.stringify({ registered: true, me: { id: '14155551234:7@s.whatsapp.net' } })}\n`;
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-whatsapp-state-'));
  roots.push(root);
  return root;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeHarness(
  root: string,
  saveCreds?: () => Promise<void>,
): {
  dependencies: WhatsAppAuthDependencies;
  emitUpdate(update: WhatsAppConnectionUpdate, socketIndex?: number): void;
  emitCreds(socketIndex?: number): void;
  saveCreds: ReturnType<typeof vi.fn>;
  requestPairingCode: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
} {
  const updateListenerGroups: Array<Array<(update: WhatsAppConnectionUpdate) => void>> = [];
  const credsListenerGroups: Array<Array<() => void>> = [];
  const requestPairingCode = vi.fn(async () => '1234-5678');
  const end = vi.fn();
  const makeSocket = (): WhatsAppAuthSocket => {
    const updateListeners: Array<(update: WhatsAppConnectionUpdate) => void> = [];
    const credsListeners: Array<() => void> = [];
    updateListenerGroups.push(updateListeners);
    credsListenerGroups.push(credsListeners);
    return {
      ev: {
        on(event, listener): void {
          if (event === 'connection.update') {
            updateListeners.push(listener as (update: WhatsAppConnectionUpdate) => void);
          } else {
            credsListeners.push(listener as () => void);
          }
        },
      },
      requestPairingCode,
      end,
    };
  };
  const save = vi.fn(
    saveCreds ??
      (async () => {
        fs.writeFileSync(path.join(root, 'store', 'auth', 'creds.json'), validCredentials());
      }),
  );
  const dependencies: WhatsAppAuthDependencies = {
    Browsers: { macOS: vi.fn(() => ['macOS', 'Chrome']) },
    DisconnectReason: { loggedOut: 401, timedOut: 408 },
    logger: {},
    fetchLatestWaWebVersion: vi.fn(async () => ({ version: [2, 3000, 1] })),
    makeCacheableSignalKeyStore: vi.fn((keys) => keys),
    makeWASocket: vi.fn(makeSocket),
    useMultiFileAuthState: vi.fn(async () => ({
      state: { creds: { registered: false }, keys: {} },
      saveCreds: save,
    })),
  };
  return {
    dependencies,
    emitUpdate: (update, socketIndex = updateListenerGroups.length - 1) =>
      updateListenerGroups[socketIndex]?.forEach((listener) => listener(update)),
    emitCreds: (socketIndex = credsListenerGroups.length - 1) =>
      credsListenerGroups[socketIndex]?.forEach((listener) => listener()),
    saveCreds: save,
    requestPairingCode,
    end,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('WhatsApp authentication persistence', () => {
  it('accepts only qr and pairing-code arguments', () => {
    expect(parseWhatsAppAuthArgs(['--method', 'qr'])).toEqual({ method: 'qr' });
    expect(parseWhatsAppAuthArgs(['--method', 'pairing-code', '--phone', '14155551234'])).toEqual({
      method: 'pairing-code',
      phone: '14155551234',
    });
    expect(() => parseWhatsAppAuthArgs(['--method', 'qr-browser'])).toThrow(/Unknown --method/);
    expect(() => parseWhatsAppAuthArgs(['--method', 'qr-terminal'])).toThrow(/Unknown --method/);
    expect(() => parseWhatsAppAuthArgs(['--method', 'pairing-code'])).toThrow(/--phone/);
    expect(() => parseWhatsAppAuthArgs(['--method', 'pairing-code', '--phone', '+1 415 555 1234'])).toThrow(
      /8 to 15 digits/,
    );
  });

  it('accepts only an ordinary parseable file with registered account identity', () => {
    const credentialsPath = makeCredentialsPath();
    fs.writeFileSync(credentialsPath, validCredentials(), { mode: 0o600 });
    expect(readPersistedWhatsAppCredentials(credentialsPath)).toMatchObject({
      registered: true,
      me: { id: '14155551234:7@s.whatsapp.net' },
    });

    fs.writeFileSync(credentialsPath, '{"registered":false}\n');
    expect(() => readPersistedWhatsAppCredentials(credentialsPath)).toThrow(/registered account/);
    fs.writeFileSync(credentialsPath, 'not-json\n');
    expect(() => readPersistedWhatsAppCredentials(credentialsPath)).toThrow(/valid JSON/);
  });

  it('rejects a symlink even when its target contains valid credentials', () => {
    const credentialsPath = makeCredentialsPath();
    const target = path.join(path.dirname(credentialsPath), 'outside.json');
    fs.writeFileSync(target, validCredentials());
    fs.symlinkSync(target, credentialsPath);

    expect(() => readPersistedWhatsAppCredentials(credentialsPath)).toThrow(/ordinary file/);
  });

  it('rejects hard-linked credential and pairing-code files without changing the other link', () => {
    const root = makeRoot();
    const state = preparePrivateWhatsAppState(root, testAuthority);
    const outsideCredentials = path.join(root, 'outside-creds.json');
    fs.writeFileSync(outsideCredentials, validCredentials(), { mode: 0o640 });
    fs.linkSync(outsideCredentials, state.credentialsPath);
    expect(() => readPersistedWhatsAppCredentials(state.credentialsPath)).toThrow(/hard-linked|readable/);

    const outsidePairing = path.join(root, 'outside-pairing.txt');
    fs.writeFileSync(outsidePairing, 'DO-NOT-CHANGE', { mode: 0o640 });
    fs.linkSync(outsidePairing, state.pairingCodeFile);
    expect(() => writePrivatePairingCode(root, state.pairingCodeFile, '1234-5678', testAuthority)).toThrow(
      /hard-linked/,
    );
    expect(fs.readFileSync(outsidePairing, 'utf8')).toBe('DO-NOT-CHANGE');
    expect(fs.statSync(outsidePairing).mode & 0o777).toBe(0o640);
  });

  it('re-checks a pairing-code target after authority validation before writing', () => {
    const root = makeRoot();
    const state = preparePrivateWhatsAppState(root, testAuthority);
    const outside = path.join(root, 'outside-pairing.txt');
    fs.writeFileSync(outside, 'DO-NOT-CHANGE', { mode: 0o640 });
    fs.writeFileSync(state.pairingCodeFile, 'old', { mode: 0o600 });
    let calls = 0;
    const swappingAuthority = {
      assertOwned(): void {
        calls += 1;
        if (calls === 1) {
          fs.unlinkSync(state.pairingCodeFile);
          fs.symlinkSync(outside, state.pairingCodeFile);
        }
      },
    };

    expect(() => writePrivatePairingCode(root, state.pairingCodeFile, '1234-5678', swappingAuthority)).toThrow(
      /ordinary file/,
    );
    expect(fs.readFileSync(outside, 'utf8')).toBe('DO-NOT-CHANGE');
  });

  it('rejects a replaced parent directory before a pairing code can escape the project tree', () => {
    const root = makeRoot();
    const state = preparePrivateWhatsAppState(root, testAuthority);
    const originalStore = path.join(root, 'store-original');
    const outsideStore = makeRoot();
    const authority = {
      assertOwned(): void {
        fs.renameSync(state.storeDir, originalStore);
        fs.symlinkSync(outsideStore, state.storeDir);
        this.assertOwned = () => undefined;
      },
    };

    expect(() => writePrivatePairingCode(root, state.pairingCodeFile, '1234-5678', authority)).toThrow(
      /ancestor.*symlink/,
    );
    expect(fs.readdirSync(outsideStore)).toEqual([]);
  });

  it('rejects a replaced parent directory before pairing-code cleanup can remove outside state', () => {
    const root = makeRoot();
    const state = preparePrivateWhatsAppState(root, testAuthority);
    writePrivatePairingCode(root, state.pairingCodeFile, '1234-5678', testAuthority);
    const originalStore = path.join(root, 'store-original');
    const outsideStore = makeRoot();
    fs.writeFileSync(path.join(outsideStore, 'pairing-code.txt'), 'outside-code', { mode: 0o600 });
    const authority = {
      assertOwned(): void {
        fs.renameSync(state.storeDir, originalStore);
        fs.symlinkSync(outsideStore, state.storeDir);
        this.assertOwned = () => undefined;
      },
    };

    expect(() => removePrivatePairingCode(root, state.pairingCodeFile, authority)).toThrow(/ancestor.*symlink/);
    expect(fs.readFileSync(path.join(outsideStore, 'pairing-code.txt'), 'utf8')).toBe('outside-code');
    expect(fs.readFileSync(path.join(originalStore, 'pairing-code.txt'), 'utf8')).toBe('1234-5678');
  });

  it('awaits saveCreds and verifies the durable file before returning success', async () => {
    const credentialsPath = makeCredentialsPath();
    let saveCompleted = false;
    const saveCreds = vi.fn(async () => {
      await Promise.resolve();
      fs.writeFileSync(credentialsPath, validCredentials(), { mode: 0o600 });
      saveCompleted = true;
    });

    const credentials = await persistAndVerifyWhatsAppCredentials(saveCreds, {
      credentialsPath,
      timeoutMs: 0,
    });

    expect(saveCreds).toHaveBeenCalledTimes(1);
    expect(saveCompleted).toBe(true);
    expect(credentials.registered).toBe(true);
  });

  it('fails when saveCreds resolves without a valid durable credentials file', async () => {
    const credentialsPath = makeCredentialsPath();
    await expect(
      persistAndVerifyWhatsAppCredentials(async () => undefined, {
        credentialsPath,
        timeoutMs: 0,
      }),
    ).rejects.toThrow(/without durable registered credentials/);
  });

  it('contains no fixed-delay success exit', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'whatsapp-auth.ts'), 'utf8');
    expect(source).not.toMatch(/setTimeout\(\(\) => process\.exit\(0\),\s*1000\)/);
    expect(source).toContain('persistAndVerifyWhatsAppCredentials');
  });

  it('rejects a symlink in any private-state ancestor', () => {
    const root = makeRoot();
    const outside = makeRoot();
    fs.symlinkSync(outside, path.join(root, 'store'));

    expect(() => preparePrivateWhatsAppState(root, testAuthority)).toThrow(/symlink/);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it(
    'does not create pairing state outside the project while its parent directory is concurrently replaced',
    { timeout: 30_000 },
    async () => {
      const root = makeRoot();
      const outside = makeRoot();
      fs.mkdirSync(path.join(root, 'store'));
      const signal = new SharedArrayBuffer(8);
      const state = new Int32Array(signal);
      const worker = new Worker(
        String.raw`
        const fs = require('node:fs');
        const path = require('node:path');
        const { workerData } = require('node:worker_threads');
        const state = new Int32Array(workerData.signal);
        const store = path.join(workerData.root, 'store');
        const saved = path.join(workerData.root, 'store-saved');
        while (Atomics.load(state, 0) === 0) {
          try {
            fs.renameSync(store, saved);
            fs.symlinkSync(workerData.outside, store);
            Atomics.add(state, 1, 1);
            fs.unlinkSync(store);
            fs.renameSync(saved, store);
          } catch {}
        }
      `,
        { eval: true, workerData: { root, outside, signal } },
      );

      try {
        while (Atomics.load(state, 1) < 10) Atomics.wait(state, 1, Atomics.load(state, 1), 1);
        for (let attempt = 0; attempt < 300; attempt += 1) {
          try {
            writePrivatePairingCode(root, path.join(root, 'store', 'pairing-code.txt'), 'dummy-code', testAuthority);
          } catch {}
          try {
            removePrivatePairingCode(root, path.join(root, 'store', 'pairing-code.txt'), testAuthority);
          } catch {}
        }
      } finally {
        Atomics.store(state, 0, 1);
        await worker.terminate();
      }

      const store = path.join(root, 'store');
      const saved = path.join(root, 'store-saved');
      try {
        if (fs.lstatSync(store).isSymbolicLink()) fs.unlinkSync(store);
      } catch {}
      if (fs.existsSync(saved) && !fs.existsSync(store)) fs.renameSync(saved, store);
      expect(Atomics.load(state, 1)).toBeGreaterThan(0);
      expect(fs.readdirSync(outside)).toEqual([]);
    },
  );

  it('rejects direct worker execution before creating private state', () => {
    const root = makeRoot();
    const result = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), path.join(import.meta.dirname, 'whatsapp-auth.ts'), '--method', 'qr'],
      { cwd: root, encoding: 'utf8' },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('has no Host maintenance lock');
    expect(fs.existsSync(path.join(root, 'store'))).toBe(false);
  });

  it('waits for delayed durable credential save before emitting one success', async () => {
    const root = makeRoot();
    const gate = deferred<void>();
    const statuses: Array<{ type: string; fields: Record<string, string> }> = [];
    const harness = makeHarness(root, async () => {
      await gate.promise;
      fs.writeFileSync(path.join(root, 'store', 'auth', 'creds.json'), validCredentials());
    });
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (type, fields) => statuses.push({ type, fields }),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());

    harness.emitUpdate({ connection: 'open' });
    await Promise.resolve();
    expect(statuses).not.toContainEqual({ type: 'WHATSAPP_AUTH', fields: { STATUS: 'success' } });
    gate.resolve();
    await run;

    expect(harness.saveCreds).toHaveBeenCalledOnce();
    expect(statuses.filter((status) => status.fields.STATUS === 'success')).toHaveLength(1);
    expect(harness.end).toHaveBeenCalledOnce();
  });

  it('fails closed when durable credential save rejects', async () => {
    const root = makeRoot();
    const statuses: Array<Record<string, string>> = [];
    const harness = makeHarness(root, async () => {
      throw new Error('disk full');
    });
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (_type, fields) => statuses.push(fields),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());
    harness.emitUpdate({ connection: 'open' });

    await expect(run).rejects.toThrow(/credential_persistence_failed/);
    expect(statuses.filter((status) => status.STATUS === 'failed')).toEqual([
      { STATUS: 'failed', ERROR: 'credential_persistence_failed' },
    ]);
  });

  it.each([
    [401, 'logged_out'],
    [408, 'qr_timeout'],
    [500, 'disconnected_500'],
  ])('turns disconnect status %s into terminal failure %s', async (statusCode, reason) => {
    const root = makeRoot();
    const statuses: Array<Record<string, string>> = [];
    const harness = makeHarness(root);
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (_type, fields) => statuses.push(fields),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());
    harness.emitUpdate({
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode } } },
    });

    await expect(run).rejects.toThrow(reason);
    expect(statuses.at(-1)).toEqual({ STATUS: 'failed', ERROR: reason });
  });

  it('times out without a connection event and emits one terminal failure', async () => {
    const root = makeRoot();
    const statuses: Array<Record<string, string>> = [];
    const harness = makeHarness(root);
    await expect(
      runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
        projectRoot: root,
        authority: testAuthority,
        timeoutMs: 5,
        emitStatus: (_type, fields) => statuses.push(fields),
      }),
    ).rejects.toThrow(/timeout/);
    expect(statuses.filter((status) => status.STATUS === 'failed')).toEqual([{ STATUS: 'failed', ERROR: 'timeout' }]);
  });

  it('serializes repeated 515 reconnects and ignores callbacks from the retired socket', async () => {
    const root = makeRoot();
    const statuses: Array<Record<string, string>> = [];
    const harness = makeHarness(root);
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (_type, fields) => statuses.push(fields),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(1));

    const restart = {
      connection: 'close' as const,
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    };
    harness.emitUpdate(restart, 0);
    harness.emitUpdate(restart, 0);
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(2));
    expect(harness.dependencies.useMultiFileAuthState).toHaveBeenCalledTimes(2);

    harness.emitUpdate({ connection: 'open' }, 0);
    harness.emitCreds(0);
    harness.emitUpdate({ connection: 'open' }, 1);
    harness.emitUpdate({ connection: 'open' }, 1);
    await run;

    expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(2);
    expect(harness.saveCreds).toHaveBeenCalledOnce();
    expect(statuses.filter((status) => status.STATUS === 'success')).toHaveLength(1);
  });

  it('drains an accepted old-socket save before the replacement socket performs the final save', async () => {
    const root = makeRoot();
    const oldSaveGate = deferred<void>();
    let saveNumber = 0;
    const harness = makeHarness(root, async () => {
      saveNumber += 1;
      if (saveNumber === 1) {
        await oldSaveGate.promise;
        fs.writeFileSync(path.join(root, 'store', 'auth', 'creds.json'), '{"registered":false}\n');
        return;
      }
      fs.writeFileSync(path.join(root, 'store', 'auth', 'creds.json'), validCredentials());
    });
    const statuses: Array<Record<string, string>> = [];
    const beforeUmask = process.umask();
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (_type, fields) => statuses.push(fields),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());
    harness.emitCreds(0);
    harness.emitUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } }, 0);
    expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(1);
    expect(statuses.some((status) => status.STATUS === 'success')).toBe(false);

    oldSaveGate.resolve();
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(2));
    harness.emitUpdate({ connection: 'open' }, 1);
    await run;

    expect(harness.saveCreds).toHaveBeenCalledTimes(2);
    expect(readPersistedWhatsAppCredentials(path.join(root, 'store', 'auth', 'creds.json')).registered).toBe(true);
    expect(statuses.filter((status) => status.STATUS === 'success')).toHaveLength(1);
    expect(process.umask()).toBe(beforeUmask);
  });

  it('rejects retired and finishing-socket updates across a 515 replacement without a post-success write', async () => {
    const root = makeRoot();
    const firstReplacementSave = deferred<void>();
    let saveNumber = 0;
    const harness = makeHarness(root, async () => {
      saveNumber += 1;
      if (saveNumber === 1) {
        await firstReplacementSave.promise;
        fs.writeFileSync(path.join(root, 'store', 'auth', 'creds.json'), '{"registered":false}\n');
        return;
      }
      fs.writeFileSync(path.join(root, 'store', 'auth', 'creds.json'), validCredentials());
    });
    const statuses: Array<Record<string, string>> = [];
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (_type, fields) => statuses.push(fields),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());
    harness.emitUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } }, 0);
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(2));

    harness.emitCreds(0);
    harness.emitCreds(1);
    harness.emitUpdate({ connection: 'open' }, 1);
    harness.emitCreds(0);
    harness.emitCreds(1);
    firstReplacementSave.resolve();
    await run;

    harness.emitCreds(0);
    harness.emitCreds(1);
    await Promise.resolve();
    expect(harness.saveCreds).toHaveBeenCalledTimes(2);
    expect(readPersistedWhatsAppCredentials(path.join(root, 'store', 'auth', 'creds.json')).registered).toBe(true);
    expect(statuses.filter((status) => status.STATUS === 'success')).toHaveLength(1);
  });

  it('stops accepting credential updates as soon as terminal success begins', async () => {
    const root = makeRoot();
    let saveNumber = 0;
    const harness = makeHarness(root, async () => {
      saveNumber += 1;
      fs.writeFileSync(
        path.join(root, 'store', 'auth', 'creds.json'),
        saveNumber === 1 ? validCredentials() : '{"registered":false}\n',
      );
    });
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());
    harness.emitUpdate({ connection: 'open' });
    harness.emitCreds();
    await run;

    expect(harness.saveCreds).toHaveBeenCalledOnce();
    expect(readPersistedWhatsAppCredentials(path.join(root, 'store', 'auth', 'creds.json')).registered).toBe(true);
  });

  it('requests a fresh pairing code after a 515 replacement connection', async () => {
    const root = makeRoot();
    const harness = makeHarness(root);
    const run = runWhatsAppAuth(['--method', 'pairing-code', '--phone', '14155551234'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      pairingDelayMs: 0,
    });
    await vi.waitFor(() => expect(harness.requestPairingCode).toHaveBeenCalledTimes(1));
    harness.emitUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } }, 0);
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(harness.requestPairingCode).toHaveBeenCalledTimes(2));
    harness.emitUpdate({ connection: 'open' }, 1);
    await run;
  });

  it('deduplicates repeated open events and secures the complete auth tree', async () => {
    const root = makeRoot();
    const authDir = path.join(root, 'store', 'auth');
    const nested = path.join(authDir, 'keys');
    const harness = makeHarness(root, async () => {
      fs.mkdirSync(nested, { mode: 0o777 });
      fs.writeFileSync(path.join(nested, 'key.json'), '{}\n', { mode: 0o666 });
      fs.writeFileSync(path.join(authDir, 'creds.json'), validCredentials(), { mode: 0o666 });
    });
    const statuses: Array<Record<string, string>> = [];
    const beforeUmask = process.umask();
    const run = runWhatsAppAuth(['--method', 'qr'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      emitStatus: (_type, fields) => statuses.push(fields),
    });
    await vi.waitFor(() => expect(harness.dependencies.makeWASocket).toHaveBeenCalledOnce());
    harness.emitUpdate({ connection: 'open' });
    harness.emitUpdate({ connection: 'open' });
    await run;
    harness.emitCreds();
    await Promise.resolve();

    expect(harness.saveCreds).toHaveBeenCalledOnce();
    expect(statuses.filter((status) => status.STATUS === 'success')).toHaveLength(1);
    expect(fs.statSync(authDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(nested).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(nested, 'key.json')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(authDir, 'creds.json')).mode & 0o777).toBe(0o600);
    expect(process.umask()).toBe(beforeUmask);
  });

  it('writes a private pairing code and removes it on failure', async () => {
    const root = makeRoot();
    const harness = makeHarness(root);
    const statuses: Array<{ type: string; fields: Record<string, string> }> = [];
    const run = runWhatsAppAuth(['--method', 'pairing-code', '--phone', '14155551234'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      pairingDelayMs: 0,
      emitStatus: (type, fields) => statuses.push({ type, fields }),
    });
    await vi.waitFor(() => expect(harness.requestPairingCode).toHaveBeenCalledOnce());
    const pairingPath = path.join(root, 'store', 'pairing-code.txt');
    await vi.waitFor(() => expect(fs.statSync(pairingPath).mode & 0o777).toBe(0o600));
    harness.emitUpdate({
      connection: 'close',
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });

    await expect(run).rejects.toThrow(/logged_out/);
    expect(fs.existsSync(pairingPath)).toBe(false);
    expect(statuses.filter((status) => status.type === 'WHATSAPP_AUTH_PAIRING_CODE')).toHaveLength(1);
  });

  it('removes the private pairing code after durable success', async () => {
    const root = makeRoot();
    const harness = makeHarness(root);
    const run = runWhatsAppAuth(['--method', 'pairing-code', '--phone', '14155551234'], harness.dependencies, {
      projectRoot: root,
      authority: testAuthority,
      timeoutMs: 2_000,
      pairingDelayMs: 0,
      emitStatus: () => undefined,
    });
    await vi.waitFor(() => expect(harness.requestPairingCode).toHaveBeenCalledOnce());
    const pairingPath = path.join(root, 'store', 'pairing-code.txt');
    await vi.waitFor(() => expect(fs.existsSync(pairingPath)).toBe(true));
    harness.emitUpdate({ connection: 'open' });

    await run;
    expect(fs.existsSync(pairingPath)).toBe(false);
  });
});
