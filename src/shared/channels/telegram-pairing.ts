import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';

import { DATA_DIR } from '../config.js';
import { getDb } from '../db/connection.js';
import { log } from '../log.js';
import { nextDelayMs } from '../util/backoff.js';

export type PairingIntent = 'main' | { kind: 'wire-to'; folder: string } | { kind: 'new-agent'; folder: string };
export type PairingStatus = 'pending' | 'registering' | 'consumed' | 'invalidated' | 'unknown';

export interface ConsumedDetails {
  claimId?: string;
  platformId: string;
  isGroup: boolean;
  name: string | null;
  adminUserId: string | null;
  consumedAt: string;
}

export interface PairingAttempt {
  candidate: string;
  platformId: string;
  at: string;
  matched: boolean;
}

export interface PairingRecord {
  code: string;
  intent: PairingIntent;
  createdAt: string;
  status: Exclude<PairingStatus, 'unknown'>;
  registration?: ConsumedDetails;
  consumed?: ConsumedDetails;
  failure?: string;
  attempts?: PairingAttempt[];
}

const MAX_ATTEMPTS_PER_RECORD = 10;
const REGISTRATION_TIMEOUT_MS = 30_000;
const RECENT_COMPLETION_DEDUP_MS = 30_000;

function intentEquals(a: PairingIntent, b: PairingIntent): boolean {
  if (a === 'main' || b === 'main') return a === b;
  return a.kind === b.kind && a.folder === b.folder;
}

interface Store {
  pairings: PairingRecord[];
}

const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)));

const consumedDetails = z.looseObject({
  claimId: z.string().optional(),
  platformId: z.string(),
  isGroup: z.boolean(),
  name: z.string().nullable(),
  adminUserId: z.string().nullable(),
  consumedAt: timestamp,
});

const pairingAttempt = z.looseObject({
  candidate: z.string().regex(/^\d{4}$/),
  platformId: z.string(),
  at: timestamp,
  matched: z.boolean(),
});

const pairingIntent = z.union([
  z.literal('main'),
  z.looseObject({ kind: z.enum(['wire-to', 'new-agent']), folder: z.string() }),
]);

const pairingRecord = z
  .looseObject({
    code: z.string().regex(/^\d{4}$/),
    intent: pairingIntent,
    createdAt: timestamp,
    status: z.enum(['pending', 'registering', 'consumed', 'invalidated']),
    registration: consumedDetails.optional(),
    consumed: consumedDetails.optional(),
    failure: z.string().optional(),
    attempts: z.array(pairingAttempt).optional(),
  })
  .refine((record) => {
    switch (record.status) {
      case 'pending':
        return record.registration === undefined && record.consumed === undefined && record.failure === undefined;
      case 'registering':
        return record.registration !== undefined && record.consumed === undefined && record.failure === undefined;
      case 'consumed':
        return record.registration === undefined && record.consumed !== undefined && record.failure === undefined;
      case 'invalidated':
        return record.registration === undefined && record.consumed === undefined;
    }
  });

const legacyStore = z.looseObject({ pairings: z.array(pairingRecord) });

const FILE_NAME = 'telegram-pairings.json';

let storePathOverride: string | null = null;
export function _setStorePathForTest(p: string | null): void {
  storePathOverride = p;
}

function storePath(): string {
  return storePathOverride ?? path.join(DATA_DIR, FILE_NAME);
}

function readLegacyStore(): Store {
  try {
    const raw = fs.readFileSync(storePath(), 'utf8');
    const parsed = legacyStore.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error('invalid pairing store shape');
    return { pairings: parsed.data.pairings };
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { pairings: [] };
    throw new Error(`Telegram pairing store is unreadable: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
}

const pairingRow = z.looseObject({
  code: z.string(),
  intent_json: z.string(),
  created_at: z.string(),
  status: z.string(),
  registration_json: z.string().nullish(),
  consumed_json: z.string().nullish(),
  failure: z.string().nullish(),
  attempts_json: z.string().nullish(),
});

function errnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

function intentKey(intent: PairingIntent): string {
  return intent === 'main' ? 'main' : `${intent.kind}:${intent.folder}`;
}

function rowToRecord(rawRow: unknown): PairingRecord {
  const row = pairingRow.safeParse(rawRow);
  if (!row.success) throw new Error('Telegram pairing row is invalid');
  const { data } = row;
  const column = (raw: string | null | undefined): unknown => (raw == null ? undefined : JSON.parse(raw));
  const record = pairingRecord.safeParse({
    code: data.code,
    intent: JSON.parse(data.intent_json),
    createdAt: data.created_at,
    status: data.status,
    registration: column(data.registration_json),
    consumed: column(data.consumed_json),
    failure: data.failure ?? undefined,
    attempts: data.attempts_json == null ? [] : JSON.parse(data.attempts_json),
  });
  if (!record.success) throw new Error(`Telegram pairing row ${data.code} is invalid`);
  return record.data;
}

function recordParams(record: PairingRecord): Record<string, string | null> {
  return {
    code: record.code,
    intent_key: intentKey(record.intent),
    intent_json: JSON.stringify(record.intent),
    created_at: record.createdAt,
    status: record.status,
    registration_json: record.registration ? JSON.stringify(record.registration) : null,
    consumed_json: record.consumed ? JSON.stringify(record.consumed) : null,
    failure: record.failure ?? null,
    attempts_json: JSON.stringify(record.attempts ?? []),
  };
}

function insertRecord(db: Database.Database, record: PairingRecord): void {
  db.prepare(
    `INSERT INTO telegram_pairings
       (code, intent_key, intent_json, created_at, status,
        registration_json, consumed_json, failure, attempts_json)
     VALUES
       (@code, @intent_key, @intent_json, @created_at, @status,
        @registration_json, @consumed_json, @failure, @attempts_json)`,
  ).run(recordParams(record));
}

function writeRecord(db: Database.Database, record: PairingRecord): void {
  const result = db
    .prepare(
      `UPDATE telegram_pairings
          SET intent_key = @intent_key,
              intent_json = @intent_json,
              created_at = @created_at,
              status = @status,
              registration_json = @registration_json,
              consumed_json = @consumed_json,
              failure = @failure,
              attempts_json = @attempts_json
        WHERE code = @code`,
    )
    .run(recordParams(record));
  if (result.changes !== 1) throw new Error(`Pairing ${record.code} disappeared during update`);
}

function readStore(db: Database.Database): Store {
  const rows: unknown[] = db.prepare('SELECT * FROM telegram_pairings ORDER BY rowid').all();
  return { pairings: rows.map(rowToRecord) };
}

const legacyImportConfirmed = new WeakSet<Database.Database>();

function ensureLegacyImported(db: Database.Database): void {
  if (legacyImportConfirmed.has(db)) return;

  const alreadyImported = db
    .prepare(`SELECT 1 FROM telegram_pairing_metadata WHERE key = 'legacy-json-imported'`)
    .get();
  if (alreadyImported) {
    legacyImportConfirmed.add(db);
    return;
  }

  const importLegacy = db.transaction(() => {
    const done = db.prepare(`SELECT 1 FROM telegram_pairing_metadata WHERE key = 'legacy-json-imported'`).get();
    if (done) return;
    const store = readLegacyStore();
    const newestByCode = new Map<string, PairingRecord>();
    let duplicateCount = 0;
    for (const record of store.pairings) {
      const previous = newestByCode.get(record.code);
      if (previous) {
        duplicateCount += 1;
        if (Date.parse(record.createdAt) < Date.parse(previous.createdAt)) continue;
      }
      newestByCode.delete(record.code);
      newestByCode.set(record.code, record);
    }
    for (const record of newestByCode.values()) {
      insertRecord(db, record);
    }
    db.prepare(`INSERT INTO telegram_pairing_metadata (key, value) VALUES ('legacy-json-imported', ?)`).run(
      new Date().toISOString(),
    );
    if (duplicateCount > 0) {
      log.warn('Legacy Telegram pairing history reused codes; imported the newest record for each code', {
        duplicateCount,
      });
    }
  });
  importLegacy.immediate();
  legacyImportConfirmed.add(db);
}

function pairingDb(): Database.Database {
  const db = getDb();
  ensureLegacyImported(db);
  return db;
}

function sweep(db: Database.Database, store: Store): boolean {
  const settled = store.pairings.filter((r) => r.status !== 'pending' && r.status !== 'registering');
  if (settled.length <= 50) return false;
  const keep = new Set(settled.slice(-50));
  const removed = store.pairings.filter(
    (record) => record.status !== 'pending' && record.status !== 'registering' && !keep.has(record),
  );
  for (const record of removed) db.prepare('DELETE FROM telegram_pairings WHERE code = ?').run(record.code);
  store.pairings = store.pairings.filter((r) => !removed.includes(r));
  return true;
}

function generateCode(active: Set<string>): string {
  for (let i = 0; i < 50; i++) {
    const code = Math.floor(Math.random() * 10000)
      .toString()
      .padStart(4, '0');
    if (!active.has(code)) return code;
  }
  throw new Error('Could not allocate a free pairing code (too many active).');
}

export async function createPairing(intent: PairingIntent): Promise<PairingRecord> {
  const db = pairingDb();
  const create = db.transaction(() => {
    const store = readStore(db);
    sweep(db, store);
    for (const r of store.pairings) {
      if (!intentEquals(r.intent, intent)) continue;
      if (r.status === 'registering' && r.registration) {
        const age = Date.now() - Date.parse(r.registration.consumedAt);
        if (r.registration.claimId && Number.isFinite(age) && age <= REGISTRATION_TIMEOUT_MS) {
          log.info('Pairing setup joined registration in progress', { code: r.code, intent });
          return r;
        }
        r.failure = 'registration timed out before a newer setup request';
        delete r.registration;
        r.status = 'invalidated';
        writeRecord(db, r);
        log.info('Stale pairing registration replaced by new request', { code: r.code, intent });
      } else if (r.status === 'pending') {
        r.status = 'invalidated';
        writeRecord(db, r);
        log.info('Pairing superseded by new request', { code: r.code, intent });
      }
    }
    const retainedCodes = new Set(store.pairings.map((r) => r.code));
    const record: PairingRecord = {
      code: generateCode(retainedCodes),
      intent,
      createdAt: new Date().toISOString(),
      status: 'pending',
    };
    insertRecord(db, record);
    log.info('Pairing created', { code: record.code, intent });
    return record;
  });
  return create.immediate();
}

export interface ConsumeInput {
  text: string;
  botUsername: string;
  platformId: string;
  isGroup: boolean;
  name?: string | null;
  adminUserId?: string | null;
}

export function extractAddressedText(text: string, botUsername: string): string | null {
  const trimmed = text.trim();
  const re = new RegExp(`^@${botUsername.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'i');
  const m = trimmed.match(re);
  if (!m) return null;
  return trimmed.slice(m[0].length).trim();
}

export function extractCode(text: string, botUsername: string): string | null {
  const addressed = extractAddressedText(text, botUsername);
  const candidate = (addressed !== null ? addressed : text).trim();
  const m = candidate.match(/^(\d{4})$/);
  return m ? m[1] : null;
}

export function extractPairingCandidateCode(text: string): string | null {
  const match = text.trim().match(/^(?:@\S+\s+)?(\d{4})$/);
  return match?.[1] ?? null;
}

export async function hasKnownPairingForMessage(text: string, botUsername: string): Promise<boolean> {
  const code = extractCode(text, botUsername);
  if (!code) return false;
  return readStore(pairingDb()).pairings.some((record) => record.code === code && isControlRecord(record));
}

export async function hasKnownPairingCandidate(text: string): Promise<boolean> {
  const code = extractPairingCandidateCode(text);
  if (!code) return false;
  return readStore(pairingDb()).pairings.some((record) => record.code === code && isControlRecord(record));
}

export type PairingMessageState =
  | { kind: 'ordinary'; code: string }
  | { kind: 'known'; code: string; createdAt: string }
  | { kind: 'wrong-attempt'; code: string; pending: Array<{ code: string; createdAt: string }> };

function readPairingStateForCode(code: string): PairingMessageState {
  const store = readStore(pairingDb());
  const matching = store.pairings.find((record) => record.code === code);
  if (matching) {
    return isControlRecord(matching)
      ? { kind: 'known', code, createdAt: matching.createdAt }
      : { kind: 'ordinary', code };
  }
  const pending = store.pairings
    .filter((record) => record.status === 'pending')
    .map((record) => ({ code: record.code, createdAt: record.createdAt }));
  return pending.length > 0 ? { kind: 'wrong-attempt', code, pending } : { kind: 'ordinary', code };
}

export function readPairingCandidateState(text: string): PairingMessageState | null {
  const code = extractPairingCandidateCode(text);
  return code ? readPairingStateForCode(code) : null;
}

export function readPairingMessageState(text: string, botUsername: string): PairingMessageState | null {
  const code = extractCode(text, botUsername);
  return code ? readPairingStateForCode(code) : null;
}

function isControlRecord(record: PairingRecord, now = Date.now()): boolean {
  if (record.status === 'pending' || record.status === 'registering') return true;
  if (record.status !== 'consumed' || !record.consumed) return false;
  const age = now - Date.parse(record.consumed.consumedAt);
  return Number.isFinite(age) && age <= RECENT_COMPLETION_DEDUP_MS;
}

function isTemporaryStoreContention(err: unknown): boolean {
  const code = errnoCode(err);
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

function registrationExpired(record: PairingRecord, now = Date.now()): boolean {
  if (record.status !== 'registering' || !record.registration) return false;
  const age = now - Date.parse(record.registration.consumedAt);
  return Number.isFinite(age) && age > REGISTRATION_TIMEOUT_MS;
}

function timeoutFailure(code: string): string {
  return `Pairing ${code} registration timed out; run setup again for a new code`;
}

function adjudicateRegistrationTimeout(code: string): PairingRecord | null {
  const db = pairingDb();
  const adjudicate = db.transaction(() => {
    const record = readStore(db).pairings.find((candidate) => candidate.code === code) ?? null;
    if (!record || !registrationExpired(record)) return record;
    record.status = 'invalidated';
    record.failure = timeoutFailure(code);
    delete record.registration;
    delete record.consumed;
    writeRecord(db, record);
    return record;
  });
  return adjudicate.immediate();
}

export type PairingClaimResult =
  { kind: 'claimed'; record: PairingRecord } | { kind: 'known' } | { kind: 'rejected' } | { kind: 'not-pairing' };

export function tryClaimPairingInCurrentTransaction(
  input: ConsumeInput,
  initialState?: PairingMessageState,
): PairingClaimResult {
  const code = initialState?.code ?? extractCode(input.text, input.botUsername);
  if (!code) return { kind: 'not-pairing' };
  if (initialState?.kind === 'ordinary') return { kind: 'not-pairing' };
  const db = pairingDb();
  const claim = db.transaction((): PairingClaimResult => {
    const store = readStore(db);
    const now = Date.now();
    sweep(db, store);

    if (initialState?.kind === 'wrong-attempt') {
      const pendingAtArrival = new Set(initialState.pending.map((record) => `${record.code}\u0000${record.createdAt}`));
      const attempt: PairingAttempt = {
        candidate: code,
        platformId: input.platformId,
        at: new Date(now).toISOString(),
        matched: false,
      };
      let invalidated = 0;
      for (const record of store.pairings) {
        if (record.status !== 'pending' || !pendingAtArrival.has(`${record.code}\u0000${record.createdAt}`)) {
          continue;
        }
        record.attempts = [...(record.attempts ?? []), attempt].slice(-MAX_ATTEMPTS_PER_RECORD);
        record.status = 'invalidated';
        writeRecord(db, record);
        invalidated += 1;
      }
      log.info('Pairing wrong attempt adjudicated against arrival-time records', {
        candidate: code,
        platformId: input.platformId,
        invalidated,
      });
      return { kind: 'rejected' };
    }

    const record = store.pairings.find((r) => r.code === code);
    if (initialState?.kind === 'known' && (!record || record.createdAt !== initialState.createdAt)) {
      return { kind: 'known' };
    }
    if (initialState?.kind === 'known' && record?.status !== 'pending') {
      return { kind: 'known' };
    }
    if (record && record.status !== 'pending') {
      return isControlRecord(record, now) ? { kind: 'known' } : { kind: 'not-pairing' };
    }
    if (!record) {
      const attempt: PairingAttempt = {
        candidate: code,
        platformId: input.platformId,
        at: new Date(now).toISOString(),
        matched: false,
      };
      let recorded = false;
      for (const r of store.pairings) {
        if (r.status !== 'pending') continue;
        r.attempts = [...(r.attempts ?? []), attempt].slice(-MAX_ATTEMPTS_PER_RECORD);
        r.status = 'invalidated';
        writeRecord(db, r);
        recorded = true;
      }
      if (recorded) {
        log.info('Pairing invalidated by wrong attempt', { candidate: code, platformId: input.platformId });
      }
      return recorded ? { kind: 'rejected' } : { kind: 'not-pairing' };
    }
    record.status = 'registering';
    record.registration = {
      claimId: randomUUID(),
      platformId: input.platformId,
      isGroup: input.isGroup,
      name: input.name ?? null,
      adminUserId: input.adminUserId ?? null,
      consumedAt: new Date(now).toISOString(),
    };
    record.attempts = [
      ...(record.attempts ?? []),
      { candidate: code, platformId: input.platformId, at: new Date(now).toISOString(), matched: true },
    ].slice(-MAX_ATTEMPTS_PER_RECORD);
    writeRecord(db, record);
    log.info('Pairing registration claimed', { code, platformId: input.platformId, intent: record.intent });
    return { kind: 'claimed', record };
  });
  return claim.immediate();
}

export async function tryClaimPairing(
  input: ConsumeInput,
  initialState?: PairingMessageState,
): Promise<PairingClaimResult> {
  return tryClaimPairingInCurrentTransaction(input, initialState);
}

export interface PairingRegistrationResult<T> {
  pairing: PairingRecord;
  value: T;
}

export async function completePairingRegistration<T>(
  code: string,
  claimId: string,
  runRegistration: () => T,
): Promise<PairingRegistrationResult<T>> {
  const db = pairingDb();
  try {
    const complete = db.transaction(() => {
      const record = readStore(db).pairings.find((candidate) => candidate.code === code);
      if (
        !record ||
        record.status !== 'registering' ||
        !record.registration ||
        record.registration.claimId !== claimId
      ) {
        throw new Error(`Pairing ${code} is not awaiting registration completion`);
      }
      if (registrationExpired(record)) {
        throw new Error(timeoutFailure(code));
      }
      const registration = record.registration;
      const value = runRegistration();
      record.status = 'consumed';
      record.consumed = { ...registration, consumedAt: new Date().toISOString() };
      delete record.registration;
      delete record.failure;
      writeRecord(db, record);
      log.info('Pairing registration completed', {
        code,
        platformId: record.consumed!.platformId,
        intent: record.intent,
      });
      return { pairing: record, value };
    });
    return complete.immediate();
  } catch (err) {
    try {
      const publishFailure = db.transaction(() => {
        const record = readStore(db).pairings.find((candidate) => candidate.code === code);
        if (!record || record.status !== 'registering' || record.registration?.claimId !== claimId) return;
        record.status = 'invalidated';
        record.failure = err instanceof Error ? err.message : String(err);
        delete record.registration;
        delete record.consumed;
        writeRecord(db, record);
      });
      publishFailure.immediate();
    } catch (storeErr) {
      log.error('Pairing registration failure could not be persisted', { code, err: storeErr });
    }
    throw err;
  }
}

export async function failPairingRegistration(code: string, claimId: string, err: unknown): Promise<void> {
  const db = pairingDb();
  const fail = db.transaction(() => {
    const record = readStore(db).pairings.find((candidate) => candidate.code === code);
    if (!record || record.status !== 'registering' || record.registration?.claimId !== claimId) return;
    record.status = 'invalidated';
    record.failure = err instanceof Error ? err.message : String(err);
    delete record.registration;
    writeRecord(db, record);
    log.error('Pairing registration failed', { code, error: record.failure, intent: record.intent });
  });
  fail.immediate();
}

export function getStatus(code: string): Promise<PairingStatus> {
  const r = readStore(pairingDb()).pairings.find((pairing) => pairing.code === code);
  return Promise.resolve(r?.status ?? 'unknown');
}

export function getPairing(code: string): Promise<PairingRecord | null> {
  return Promise.resolve(readStore(pairingDb()).pairings.find((pairing) => pairing.code === code) ?? null);
}

export interface WaitForPairingOptions {
  pollMs?: number;
  onAttempt?: (attempt: PairingAttempt) => void;
}

export async function waitForPairing(code: string, opts: WaitForPairingOptions = {}): Promise<PairingRecord> {
  const pollMs = opts.pollMs ?? 1000;
  return new Promise<PairingRecord>((resolve, reject) => {
    let pollTimer: NodeJS.Timeout | null = null;
    let settled = false;
    const POLL_CAP_MS = 1000;
    let pollAttempt = 0;

    const cleanup = () => {
      settled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };

    let seenAttempts = 0;
    let checkRunning = false;
    const check = async () => {
      if (settled) return;
      if (checkRunning) return;
      checkRunning = true;
      try {
        const r = await getPairing(code);
        if (!r) {
          cleanup();
          reject(new Error(`Pairing ${code} disappeared`));
          return;
        }
        if (opts.onAttempt && r.attempts) {
          for (let i = seenAttempts; i < r.attempts.length; i++) {
            const a = r.attempts[i];
            if (!a.matched) {
              try {
                opts.onAttempt(a);
              } catch {}
            }
          }
          seenAttempts = r.attempts.length;
        }
        if (r.status === 'consumed') {
          cleanup();
          resolve(r);
          return;
        }
        if (registrationExpired(r)) {
          const decided = adjudicateRegistrationTimeout(code);
          if (decided?.status === 'consumed') {
            cleanup();
            resolve(decided);
            return;
          }
          if (decided?.status === 'invalidated') {
            cleanup();
            reject(new Error(decided.failure ?? timeoutFailure(code)));
            return;
          }
          return;
        }
        if (r.status === 'invalidated') {
          cleanup();
          if (r.failure) {
            reject(new Error(`Pairing ${code} registration failed: ${r.failure}`));
            return;
          }
          const lastMiss = r.attempts
            ?.slice()
            .reverse()
            .find((a) => !a.matched);
          reject(new Error(`Pairing ${code} invalidated by wrong code${lastMiss ? ` (${lastMiss.candidate})` : ''}`));
          return;
        }
      } catch (err) {
        if (isTemporaryStoreContention(err)) return;
        cleanup();
        reject(err);
      } finally {
        checkRunning = false;
      }
    };

    const schedulePoll = () => {
      if (settled) return;
      pollAttempt += 1;
      const delay = nextDelayMs(pollAttempt, { baseMs: pollMs, capMs: POLL_CAP_MS, jitterRatio: 0 });
      pollTimer = setTimeout(() => {
        void check().finally(schedulePoll);
      }, delay);
    };

    schedulePoll();
    void check();
  });
}

export function _resetForTest(): void {
  for (const candidate of [storePath(), `${storePath()}.guard`, `${storePath()}.owner-lock`]) {
    try {
      fs.unlinkSync(candidate);
    } catch {}
  }
}
