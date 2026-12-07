import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';

import { closeDb, getDb, initTestDb } from '../db/connection.js';
import { migration084CreateTelegramPairings } from '../db/migrations/084-telegram-pairings.js';

vi.mock('../log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  createPairing,
  tryClaimPairing,
  tryClaimPairingInCurrentTransaction,
  completePairingRegistration,
  failPairingRegistration,
  getStatus,
  getPairing,
  waitForPairing,
  extractCode,
  extractAddressedText,
  hasKnownPairingCandidate,
  hasKnownPairingForMessage,
  readPairingMessageState,
  _setStorePathForTest,
  _resetForTest,
  type PairingIntent,
  type PairingClaimResult,
  type PairingRecord,
} from './telegram-pairing.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-pair-'));
  const db = initTestDb();
  migration084CreateTelegramPairings.up(db);
  _setStorePathForTest(path.join(tmpDir, 'pairings.json'));
});

afterEach(() => {
  _resetForTest();
  _setStorePathForTest(null);
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function updateDetailsTime(code: string, column: 'registration_json' | 'consumed_json', time: string): void {
  const db = getDb();
  const row = db.prepare(`SELECT ${column} AS details FROM telegram_pairings WHERE code = ?`).get(code) as {
    details: string;
  };
  const details = JSON.parse(row.details) as { consumedAt: string };
  details.consumedAt = time;
  db.prepare(`UPDATE telegram_pairings SET ${column} = ? WHERE code = ?`).run(JSON.stringify(details), code);
}

function claimedRecord(result: PairingClaimResult): PairingRecord {
  expect(result.kind).toBe('claimed');
  if (result.kind !== 'claimed') throw new Error(`expected claimed, got ${result.kind}`);
  return result.record;
}

function registrationClaimId(record: PairingRecord): string {
  const claimId = record.registration?.claimId;
  if (!claimId) throw new Error('claim missing claimId');
  return claimId;
}

async function completeClaim(record: PairingRecord): Promise<PairingRecord> {
  const completed = await completePairingRegistration(record.code, registrationClaimId(record), () => undefined);
  return completed.pairing;
}

describe('extractAddressedText', () => {
  it('strips @botname prefix', () => {
    expect(extractAddressedText('@nanobot 1234', 'nanobot')).toBe('1234');
  });
  it('is case-insensitive', () => {
    expect(extractAddressedText('@NanoBot hello', 'nanobot')).toBe('hello');
  });
  it('returns null when not addressed', () => {
    expect(extractAddressedText('hello 1234', 'nanobot')).toBeNull();
  });
  it('returns null when address is mid-text', () => {
    expect(extractAddressedText('hi @nanobot 1234', 'nanobot')).toBeNull();
  });
});

describe('extractCode', () => {
  it('accepts a bare 4-digit code', () => {
    expect(extractCode('0349', 'nanobot')).toBe('0349');
  });
  it('accepts 4-digit code after @botname', () => {
    expect(extractCode('@nanobot 0042', 'nanobot')).toBe('0042');
  });
  it('rejects non-4-digit numbers', () => {
    expect(extractCode('@nanobot 12345', 'nanobot')).toBeNull();
    expect(extractCode('@nanobot 12', 'nanobot')).toBeNull();
    expect(extractCode('12345', 'nanobot')).toBeNull();
  });
  it('rejects loose matches with surrounding text', () => {
    expect(extractCode('my pin is 0349', 'nanobot')).toBeNull();
    expect(extractCode('0349 thanks', 'nanobot')).toBeNull();
  });
});

describe('createPairing', () => {
  it('generates a 4-digit code', async () => {
    const r = await createPairing('main');
    expect(r.code).toMatch(/^\d{4}$/);
    expect(r.status).toBe('pending');
  });

  it('does not collide with active codes', async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const r = await createPairing({ kind: 'wire-to', folder: `f${i}` });
      await expect(getStatus(r.code)).resolves.toBe('pending');
      expect(codes.has(r.code)).toBe(false);
      codes.add(r.code);
    }
  });

  it('does not reuse a retained consumed code', async () => {
    const first = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: first.code, botUsername: 'b', platformId: 'tg:1', isGroup: false }),
    );
    await completeClaim(claim);

    const oldNumber = Number(first.code);
    const nextNumber = (oldNumber + 1) % 10_000;
    const random = vi
      .spyOn(Math, 'random')
      .mockReturnValueOnce((oldNumber + 0.5) / 10_000)
      .mockReturnValue((nextNumber + 0.5) / 10_000);
    try {
      const second = await createPairing({ kind: 'wire-to', folder: 'other' });
      expect(second.code).toBe(nextNumber.toString().padStart(4, '0'));
      expect(second.code).not.toBe(first.code);
    } finally {
      random.mockRestore();
    }
  });

  it('serializes setup writers from separate processes without losing a record', async () => {
    const dbPath = path.join(tmpDir, 'cross-process.db');
    const legacyStore = path.join(tmpDir, 'cross-process.json');
    const moduleUrl = pathToFileURL(path.resolve('src/shared/channels/telegram-pairing.ts')).href;
    const connectionUrl = pathToFileURL(path.resolve('src/shared/db/connection.ts')).href;
    const migrationUrl = pathToFileURL(path.resolve('src/shared/db/migrations/084-telegram-pairings.ts')).href;
    const script = `
      import fs from 'fs';
      import { _setStorePathForTest, createPairing } from ${JSON.stringify(moduleUrl)};
      import { initDb } from ${JSON.stringify(connectionUrl)};
      import { migration084CreateTelegramPairings } from ${JSON.stringify(migrationUrl)};
      const dbPath = process.argv[1];
      const legacyStore = process.argv[2];
      const folder = process.argv[3];
      const db = initDb(dbPath);
      migration084CreateTelegramPairings.up(db);
      _setStorePathForTest(legacyStore);
      fs.writeFileSync(legacyStore + '.' + folder + '.ready', 'ready');
      while (!fs.existsSync(legacyStore + '.go')) await new Promise((resolve) => setTimeout(resolve, 5));
      await createPairing({ kind: 'wire-to', folder });
    `;
    const folders = ['a', 'b', 'c', 'd'];
    const children = folders.map(
      (folder) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '--eval', script, dbPath, legacyStore, folder],
            { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'] },
          );
          let stderr = '';
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`pairing child ${folder} exited ${code}: ${stderr}`));
          });
        }),
    );
    const deadline = Date.now() + 10_000;
    while (folders.some((folder) => !fs.existsSync(`${legacyStore}.${folder}.ready`))) {
      if (Date.now() > deadline) throw new Error('pairing children did not reach the start barrier');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    fs.writeFileSync(`${legacyStore}.go`, 'go');
    await Promise.all(children);

    const crossDb = new Database(dbPath, { readonly: true });
    const intents = (crossDb.prepare('SELECT intent_json FROM telegram_pairings').all() as { intent_json: string }[])
      .map((row) => (JSON.parse(row.intent_json) as Exclude<PairingIntent, 'main'>).folder)
      .sort();
    crossDb.close();
    expect(intents).toEqual(folders);
  }, 20_000);
});

describe('tryClaimPairing', () => {
  it('checks an active code without completing registration', async () => {
    const pairing = await createPairing('main');

    await expect(hasKnownPairingForMessage(`@nanobot ${pairing.code}`, 'nanobot')).resolves.toBe(true);
    await expect(getStatus(pairing.code)).resolves.toBe('pending');
    await expect(hasKnownPairingForMessage('9999', 'nanobot')).resolves.toBe(false);

    await tryClaimPairing({
      text: pairing.code,
      botUsername: 'nanobot',
      platformId: 'telegram:123',
      isGroup: false,
    });
    await expect(hasKnownPairingForMessage(pairing.code, 'nanobot')).resolves.toBe(true);
    await expect(getStatus(pairing.code)).resolves.toBe('registering');
  });

  it('reports consumed only after registration completion', async () => {
    const r = await createPairing('main');
    const claimed = await tryClaimPairing({
      text: `@nanobot ${r.code}`,
      botUsername: 'nanobot',
      platformId: 'telegram:123',
      isGroup: false,
      adminUserId: 'u1',
    });
    const claim = claimedRecord(claimed);
    expect(claim.status).toBe('registering');
    expect(claim.registration?.platformId).toBe('telegram:123');
    expect(claim.registration?.adminUserId).toBe('u1');
    const consumed = await completeClaim(claim);
    expect(consumed.status).toBe('consumed');
    expect(consumed.consumed?.platformId).toBe('telegram:123');
    await expect(getStatus(r.code)).resolves.toBe('consumed');
  });

  it('rolls a pairing claim back with the surrounding inbound receipt transaction', async () => {
    getDb().exec('CREATE TABLE pairing_atomic_receipt_probe (value TEXT NOT NULL)');
    const pairing = await createPairing('main');
    const state = readPairingMessageState(pairing.code, 'b');
    const consume = getDb().transaction(() => {
      getDb().prepare('INSERT INTO pairing_atomic_receipt_probe (value) VALUES (?)').run('terminal-receipt');
      const result = tryClaimPairingInCurrentTransaction(
        { text: pairing.code, botUsername: 'b', platformId: 'telegram:1', isGroup: false },
        state ?? undefined,
      );
      expect(result.kind).toBe('claimed');
      throw new Error('terminal receipt commit failed');
    });

    expect(() => consume.immediate()).toThrow('terminal receipt commit failed');
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM pairing_atomic_receipt_probe').get()).toEqual({ count: 0 });
    await expect(getStatus(pairing.code)).resolves.toBe('pending');
  });

  it('publishes a registration failure instead of false success', async () => {
    const r = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({
        text: r.code,
        botUsername: 'nanobot',
        platformId: 'telegram:123',
        isGroup: false,
      }),
    );
    const waiter = waitForPairing(r.code, { pollMs: 10 });
    await failPairingRegistration(r.code, registrationClaimId(claim), new Error('central DB rejected registration'));
    await expect(waiter).rejects.toThrow(/registration failed: central DB rejected registration/);
  });

  it('returns null on no match (silent drop)', async () => {
    await createPairing('main');
    const out = await tryClaimPairing({
      text: '@nanobot 9999',
      botUsername: 'nanobot',
      platformId: 'x',
      isGroup: false,
    });
    expect(out.kind).toBe('rejected');
  });

  it('invalidates only the pending records that existed when a wrong guess arrived', async () => {
    const first = await createPairing('main');
    const state = readPairingMessageState('9999', 'b');
    expect(state?.kind).toBe('wrong-attempt');
    const replacement = await createPairing('main');

    await expect(
      tryClaimPairing({ text: '9999', botUsername: 'b', platformId: 'attacker', isGroup: false }, state ?? undefined),
    ).resolves.toEqual({ kind: 'rejected' });

    await expect(getStatus(first.code)).resolves.toBe('invalidated');
    await expect(getStatus(replacement.code)).resolves.toBe('pending');
  });

  it('cannot use an ordinary earlier message to claim a code created later', async () => {
    const state = readPairingMessageState('1234', 'b');
    expect(state).toEqual({ kind: 'ordinary', code: '1234' });
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.12345);
    try {
      const pairing = await createPairing('main');
      expect(pairing.code).toBe('1234');

      await expect(
        tryClaimPairing(
          { text: '1234', botUsername: 'b', platformId: 'earlier-sender', isGroup: false },
          state ?? undefined,
        ),
      ).resolves.toEqual({ kind: 'not-pairing' });
      await expect(getStatus(pairing.code)).resolves.toBe('pending');
    } finally {
      random.mockRestore();
    }
  });

  it('keeps an arrival-time valid code terminal after a newer setup invalidates it', async () => {
    const first = await createPairing('main');
    const state = readPairingMessageState(first.code, 'b');
    expect(state?.kind).toBe('known');
    await createPairing('main');

    await expect(
      tryClaimPairing(
        { text: first.code, botUsername: 'b', platformId: 'original-sender', isGroup: false },
        state ?? undefined,
      ),
    ).resolves.toEqual({ kind: 'known' });
  });

  it('matches a bare code without @botname addressing', async () => {
    const r = await createPairing('main');
    const out = await tryClaimPairing({
      text: r.code,
      botUsername: 'nanobot',
      platformId: 'x',
      isGroup: false,
    });
    expect(claimedRecord(out).status).toBe('registering');
  });

  it('cannot be consumed twice', async () => {
    const r = await createPairing('main');
    await tryClaimPairing({ text: `@b ${r.code}`, botUsername: 'b', platformId: 'p', isGroup: false });
    const second = await tryClaimPairing({ text: `@b ${r.code}`, botUsername: 'b', platformId: 'p', isGroup: false });
    expect(second.kind).toBe('known');
  });

  it('starts the duplicate-delivery window when registration finishes', async () => {
    const r = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'p', isGroup: false }),
    );
    const claimedAt = new Date(Date.now() - 10_000).toISOString();
    updateDetailsTime(r.code, 'registration_json', claimedAt);

    const completed = await completePairingRegistration(r.code, registrationClaimId(claim), () => undefined);
    expect(Date.parse(completed.pairing.consumed!.consumedAt)).toBeGreaterThan(Date.parse(claimedAt));
    await expect(hasKnownPairingForMessage(r.code, 'b')).resolves.toBe(true);
  });

  it('refuses an expired claim before registration side effects run', async () => {
    const r = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'p', isGroup: false }),
    );
    updateDetailsTime(r.code, 'registration_json', new Date(Date.now() - 31_000).toISOString());
    let registrationExecuted = false;

    await expect(
      completePairingRegistration(r.code, registrationClaimId(claim), () => {
        registrationExecuted = true;
      }),
    ).rejects.toThrow(/registration timed out/);

    expect(registrationExecuted).toBe(false);
    await expect(getStatus(r.code)).resolves.toBe('invalidated');
  });

  it('returns an older consumed code to ordinary chat after the duplicate-delivery window', async () => {
    const r = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'p', isGroup: false }),
    );
    await completeClaim(claim);
    updateDetailsTime(r.code, 'consumed_json', '2026-01-01T00:00:00.000Z');

    await expect(hasKnownPairingForMessage(r.code, 'b')).resolves.toBe(false);
    await expect(tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'p', isGroup: false })).resolves.toEqual(
      { kind: 'not-pairing' },
    );
  });

  it('does not invalidate another pending intent when a registering code is delivered twice', async () => {
    const a = await createPairing({ kind: 'wire-to', folder: 'a' });
    const b = await createPairing({ kind: 'wire-to', folder: 'b' });
    claimedRecord(await tryClaimPairing({ text: a.code, botUsername: 'b', platformId: 'p', isGroup: false }));

    const duplicate = await tryClaimPairing({ text: a.code, botUsername: 'b', platformId: 'p', isGroup: false });

    expect(duplicate.kind).toBe('known');
    await expect(getStatus(a.code)).resolves.toBe('registering');
    await expect(getStatus(b.code)).resolves.toBe('pending');
  });

  it('invalidates the pairing when the database transaction fails', async () => {
    getDb().exec('CREATE TABLE pairing_registration_probe (value TEXT NOT NULL)');
    const r = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'p', isGroup: false }),
    );
    const waiter = waitForPairing(r.code, { pollMs: 10 });

    await expect(
      completePairingRegistration(r.code, registrationClaimId(claim), () => {
        getDb().prepare('INSERT INTO pairing_registration_probe (value) VALUES (?)').run('must-roll-back');
        throw new Error('SQLite commit failed');
      }),
    ).rejects.toThrow('SQLite commit failed');
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM pairing_registration_probe').get()).toEqual({ count: 0 });
    await expect(waiter).rejects.toThrow(/registration failed: SQLite commit failed/);
  });

  it('cannot consume an invalidated pairing', async () => {
    const r = await createPairing('main');
    await tryClaimPairing({ text: '9999', botUsername: 'b', platformId: 'p', isGroup: false });
    const out = await tryClaimPairing({ text: `@b ${r.code}`, botUsername: 'b', platformId: 'p', isGroup: false });
    expect(out.kind).toBe('not-pairing');
    await expect(getStatus(r.code)).resolves.toBe('invalidated');
  });
});

describe('getStatus', () => {
  it('returns unknown for missing codes', () => {
    return expect(getStatus('0000')).resolves.toBe('unknown');
  });

  it('throws instead of treating a corrupt pairing store as empty', async () => {
    fs.writeFileSync(path.join(tmpDir, 'pairings.json'), '{not-json');
    await expect(hasKnownPairingCandidate('1234')).rejects.toThrow(/pairing store is unreadable/i);
  });

  it('throws instead of treating a structurally invalid pairing store as empty', async () => {
    fs.writeFileSync(path.join(tmpDir, 'pairings.json'), '{}');
    await expect(hasKnownPairingCandidate('1234')).rejects.toThrow(/pairing store is unreadable/i);
  });

  it('accepts consumed records written before claim fencing was introduced', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'pairings.json'),
      JSON.stringify({
        pairings: [
          {
            code: '1234',
            intent: 'main',
            createdAt: '2026-08-01T00:00:00.000Z',
            status: 'consumed',
            consumed: {
              platformId: 'telegram:1',
              isGroup: false,
              name: null,
              adminUserId: '1',
              consumedAt: '2026-08-01T00:00:01.000Z',
            },
          },
        ],
      }),
    );

    await expect(getStatus('1234')).resolves.toBe('consumed');
    await expect(hasKnownPairingForMessage('1234', 'bot')).resolves.toBe(false);
  });

  it('imports the newest record when the legacy history reused a settled code', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'pairings.json'),
      JSON.stringify({
        pairings: [
          {
            code: '1234',
            intent: 'main',
            createdAt: '2026-08-01T00:00:00.000Z',
            status: 'invalidated',
          },
          {
            code: '1234',
            intent: { kind: 'wire-to', folder: 'newer' },
            createdAt: '2026-08-02T00:00:00.000Z',
            status: 'pending',
          },
        ],
      }),
    );

    await expect(getPairing('1234')).resolves.toMatchObject({
      status: 'pending',
      intent: { kind: 'wire-to', folder: 'newer' },
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM telegram_pairings WHERE code = ?').get('1234')).toEqual({
      count: 1,
    });
  });

  it('does not mark malformed legacy attempts as imported and can retry after repair', async () => {
    const legacyPath = path.join(tmpDir, 'pairings.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        pairings: [
          {
            code: '1234',
            intent: 'main',
            createdAt: '2026-08-01T00:00:00.000Z',
            status: 'pending',
            attempts: { candidate: '9999' },
          },
        ],
      }),
    );

    expect(() => getStatus('1234')).toThrow(/pairing store is unreadable/i);
    expect(
      getDb()
        .prepare("SELECT COUNT(*) AS count FROM telegram_pairing_metadata WHERE key = 'legacy-json-imported'")
        .get(),
    ).toEqual({ count: 0 });

    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        pairings: [
          {
            code: '1234',
            intent: 'main',
            createdAt: '2026-08-01T00:00:00.000Z',
            status: 'pending',
            attempts: [],
          },
        ],
      }),
    );
    await expect(getStatus('1234')).resolves.toBe('pending');
  });
});

describe('waitForPairing', () => {
  it('resolves when consumed', async () => {
    const r = await createPairing('main');
    const p = waitForPairing(r.code, { pollMs: 50 });
    setTimeout(async () => {
      const claim = claimedRecord(
        await tryClaimPairing({
          text: `@b ${r.code}`,
          botUsername: 'b',
          platformId: 'tg:1',
          isGroup: true,
          name: 'Group',
        }),
      );
      await completeClaim(claim);
    }, 100);
    const consumed = await p;
    expect(consumed.status).toBe('consumed');
    expect(consumed.consumed?.name).toBe('Group');
  });

  it('rejects on invalidation', async () => {
    const r = await createPairing('main');
    const waiter = waitForPairing(r.code, { pollMs: 30 });
    setTimeout(() => {
      tryClaimPairing({ text: '0000', botUsername: 'b', platformId: 'tg:1', isGroup: false });
    }, 60);
    await expect(waiter).rejects.toThrow(/invalidated/);
  });

  it('atomically invalidates a timed-out claim and fences delayed completion', async () => {
    const r = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'tg:1', isGroup: false }),
    );
    updateDetailsTime(r.code, 'registration_json', new Date(Date.now() - 31_000).toISOString());

    await expect(waitForPairing(r.code, { pollMs: 10 })).rejects.toThrow(/registration timed out/);
    let registrationExecuted = false;
    await expect(
      completePairingRegistration(r.code, registrationClaimId(claim), () => {
        registrationExecuted = true;
      }),
    ).rejects.toThrow(/not awaiting registration completion/);

    expect(registrationExecuted).toBe(false);
    await expect(getStatus(r.code)).resolves.toBe('invalidated');
  });
});

describe('replace-by-default', () => {
  it('supersedes an existing pending pairing with the same intent', async () => {
    const first = await createPairing('main');
    const second = await createPairing('main');
    await expect(getStatus(first.code)).resolves.toBe('invalidated');
    await expect(getStatus(second.code)).resolves.toBe('pending');
  });

  it('joins a recent registration instead of cancelling work already executing in the host', async () => {
    const first = await createPairing('main');
    await tryClaimPairing({
      text: first.code,
      botUsername: 'b',
      platformId: 'telegram:1',
      isGroup: false,
    });

    const second = await createPairing('main');
    expect(second.code).toBe(first.code);
    await expect(getStatus(first.code)).resolves.toBe('registering');
  });

  it('fences a stale host claim before it can execute registration work', async () => {
    const first = await createPairing('main');
    const claim = claimedRecord(
      await tryClaimPairing({ text: first.code, botUsername: 'b', platformId: 'telegram:1', isGroup: false }),
    );
    updateDetailsTime(first.code, 'registration_json', new Date(Date.now() - 31_000).toISOString());

    const second = await createPairing('main');
    let registrationExecuted = false;
    await expect(
      completePairingRegistration(first.code, registrationClaimId(claim), () => {
        registrationExecuted = true;
      }),
    ).rejects.toThrow(/not awaiting registration completion/);

    expect(registrationExecuted).toBe(false);
    expect(second.code).not.toBe(first.code);
    await expect(getStatus(second.code)).resolves.toBe('pending');
  });

  it('does not supersede pairings with a different intent', async () => {
    const a = await createPairing({ kind: 'wire-to', folder: 'work' });
    const b = await createPairing({ kind: 'wire-to', folder: 'side' });
    await expect(getStatus(a.code)).resolves.toBe('pending');
    await expect(getStatus(b.code)).resolves.toBe('pending');
  });

  it('causes waitForPairing on the old code to reject as invalidated', async () => {
    const first = await createPairing('main');
    const waiter = waitForPairing(first.code, { pollMs: 30 });
    await new Promise((r) => setTimeout(r, 50));
    await createPairing('main');
    await expect(waiter).rejects.toThrow(/invalidated/);
  });
});

describe('attempt tracking', () => {
  it('fires onAttempt for a wrong code, invalidates the pairing, and rejects the waiter', async () => {
    const r = await createPairing('main');
    const attempts: string[] = [];
    const waiter = waitForPairing(r.code, {
      pollMs: 30,
      onAttempt: (a) => attempts.push(a.candidate),
    });
    setTimeout(() => {
      tryClaimPairing({ text: '9999', botUsername: 'b', platformId: 'tg:1', isGroup: false });
    }, 60);
    await expect(waiter).rejects.toThrow(/invalidated by wrong code \(9999\)/);
    expect(attempts).toEqual(['9999']);
    await expect(getStatus(r.code)).resolves.toBe('invalidated');
  });

  it('a correct code consumes without firing onAttempt', async () => {
    const r = await createPairing('main');
    const attempts: string[] = [];
    const waiter = waitForPairing(r.code, {
      pollMs: 30,
      onAttempt: (a) => attempts.push(a.candidate),
    });
    setTimeout(async () => {
      const claim = claimedRecord(
        await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'tg:1', isGroup: false }),
      );
      await completeClaim(claim);
    }, 60);
    const consumed = await waiter;
    expect(consumed.status).toBe('consumed');
    expect(attempts).toEqual([]);
  });

  it('ignores non-code messages and keeps the pairing pending', async () => {
    const r = await createPairing('main');
    await tryClaimPairing({ text: 'hello there', botUsername: 'b', platformId: 'p', isGroup: false });
    const after = await getPairing(r.code);
    expect(after?.status).toBe('pending');
    expect(after?.attempts ?? []).toHaveLength(0);
  });

  it('a second code attempt after invalidation does not match', async () => {
    const r = await createPairing('main');
    await tryClaimPairing({ text: '9999', botUsername: 'b', platformId: 'p', isGroup: false });
    const retry = await tryClaimPairing({ text: r.code, botUsername: 'b', platformId: 'p', isGroup: false });
    expect(retry.kind).toBe('not-pairing');
  });
});

describe('intent passthrough', () => {
  it('preserves wire-to and new-agent intents', async () => {
    const a = await createPairing({ kind: 'wire-to', folder: 'work' });
    const b = await createPairing({ kind: 'new-agent', folder: 'side' });
    const ca = await tryClaimPairing({ text: `@b ${a.code}`, botUsername: 'b', platformId: 'p1', isGroup: true });
    const cb = await tryClaimPairing({ text: `@b ${b.code}`, botUsername: 'b', platformId: 'p2', isGroup: true });
    expect(claimedRecord(ca).intent).toEqual({ kind: 'wire-to', folder: 'work' });
    expect(claimedRecord(cb).intent).toEqual({ kind: 'new-agent', folder: 'side' });
  });
});

describe('stored pairing decoding', () => {
  function insertRaw(columns: Record<string, string | null>): void {
    const names = Object.keys(columns);
    getDb()
      .prepare(`INSERT INTO telegram_pairings (${names.join(', ')}) VALUES (${names.map((n) => '@' + n).join(', ')})`)
      .run(columns);
  }
  const at = '2026-01-02T03:04:05.000Z';

  it('reads a row of the older format: no claim id, no attempts column value, unknown fields', async () => {
    insertRaw({
      code: '1234',
      intent_key: 'wire-to:alpha',
      intent_json: JSON.stringify({ kind: 'wire-to', folder: 'alpha', legacyNote: 'kept' }),
      created_at: at,
      status: 'consumed',
      consumed_json: JSON.stringify({
        platformId: 'telegram:1',
        isGroup: false,
        name: null,
        adminUserId: null,
        consumedAt: at,
        futureField: 1,
      }),
    });
    const record = await getPairing('1234');
    expect(record).toMatchObject({
      code: '1234',
      intent: { kind: 'wire-to', folder: 'alpha' },
      status: 'consumed',
      consumed: { platformId: 'telegram:1', isGroup: false },
      attempts: [],
    });
    expect(record?.consumed?.claimId).toBeUndefined();
  });

  it('rejects a row whose fields do not match its status', async () => {
    insertRaw({
      code: '4321',
      intent_key: 'main',
      intent_json: JSON.stringify('main'),
      created_at: at,
      status: 'pending',
      failure: 'left over',
    });
    expect(() => getPairing('4321')).toThrow(/invalid/);
  });

  it('rejects a row whose intent or attempts are malformed', async () => {
    insertRaw({
      code: '5555',
      intent_key: 'x',
      intent_json: JSON.stringify({ kind: 'other', folder: 'a' }),
      created_at: at,
      status: 'pending',
    });
    expect(() => getPairing('5555')).toThrow(/invalid/);
  });
});
