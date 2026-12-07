import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from '../db/connection.js';
import type { RecordAuditEventInput } from '../db/audit-events.js';
import {
  FAILURE_LIMIT,
  FAILURE_LOCK_SECONDS,
  FallbackAuthError,
  FallbackService,
  RECOVERY_CODE_COUNT,
  TOTP_SETUP_TTL_SECONDS,
  normalizeRecoveryCode,
} from './fallbacks.js';
import { hotp, totpStep } from './totp.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

const ORIGIN = new URL('https://nano.example.test');
let clock = 1_800_000_000;
let audit: RecordAuditEventInput[] = [];
let signingSecret = crypto.randomBytes(32);

function service(overrides: { secret?: Buffer | null; origin?: URL } = {}): FallbackService {
  return new FallbackService({
    origin: overrides.origin ?? ORIGIN,
    persistentSecret: overrides.secret === undefined ? signingSecret : overrides.secret,
    now: () => clock,
    recordAudit: (input) => audit.push(input),
  });
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.replace(/\s/g, '')) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function codeAt(manualKey: string, seconds: number): string {
  return hotp(base32Decode(manualKey), totpStep(seconds));
}

function bind(svc: FallbackService): { key: string; codes: string[] } {
  const setup = svc.beginTotpSetup('operator');
  const { recoveryCodes } = svc.confirmTotpSetup(setup.setupId, codeAt(setup.manualKey, clock), 'operator');
  return { key: setup.manualKey, codes: recoveryCodes ?? [] };
}

function expectReason(fn: () => unknown, reason: FallbackAuthError['reason']): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(FallbackAuthError);
    expect((err as FallbackAuthError).reason).toBe(reason);
    return;
  }
  throw new Error(`expected FallbackAuthError(${reason})`);
}

beforeEach(() => {
  initMigratedTestDb();
  clock = 1_800_000_000;
  audit = [];
  signingSecret = crypto.randomBytes(32);
});

afterEach(() => closeDb());

describe('authenticator binding', () => {
  it('stays disabled until a first code from the new secret verifies', () => {
    const svc = service();
    const setup = svc.beginTotpSetup('operator');
    expect(svc.hasTotp()).toBe(false);
    expect(svc.status().totp.enabled).toBe(false);
    expectReason(() => svc.confirmTotpSetup(setup.setupId, '000000', 'operator'), 'invalid_code');
    expect(svc.hasTotp()).toBe(false);

    const { recoveryCodes } = svc.confirmTotpSetup(setup.setupId, codeAt(setup.manualKey, clock), 'operator');
    expect(svc.hasTotp()).toBe(true);
    expect(recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(svc.status()).toMatchObject({ available: true, totp: { enabled: true }, recovery: { unused: 10 } });
  });

  it('never stores the secret in clear and never audits it', () => {
    const svc = service();
    const setup = svc.beginTotpSetup('operator');
    const compact = setup.manualKey.replace(/\s/g, '');
    const pending = getDb().prepare('SELECT secret_envelope FROM dashboard_totp_pending').get() as {
      secret_envelope: string;
    };
    expect(pending.secret_envelope).not.toContain(compact);
    svc.confirmTotpSetup(setup.setupId, codeAt(setup.manualKey, clock), 'operator');
    const row = getDb().prepare('SELECT secret_envelope FROM dashboard_totp').get() as { secret_envelope: string };
    expect(row.secret_envelope).not.toContain(compact);
    expect(base32Decode(compact).toString('base64url')).not.toBe('');
    expect(row.secret_envelope).not.toContain(base32Decode(compact).toString('base64url'));
    expect(JSON.stringify(audit)).not.toContain(compact);
    expect(JSON.stringify(audit)).not.toContain('otpauth');
  });

  it('expires an unconfirmed setup after ten minutes and keeps the active authenticator', () => {
    const svc = service();
    const first = bind(svc);
    clock += 60;
    const setup = svc.beginTotpSetup('operator');
    clock += TOTP_SETUP_TTL_SECONDS;
    expectReason(
      () => svc.confirmTotpSetup(setup.setupId, codeAt(setup.manualKey, clock), 'operator'),
      'setup_expired',
    );
    expect(svc.loginWithTotp(codeAt(first.key, clock), {})).toBe('operator');
  });

  it('lets only one confirmation of a setup succeed and spends the confirming step', () => {
    const svc = service();
    const setup = svc.beginTotpSetup('operator');
    const code = codeAt(setup.manualKey, clock);
    svc.confirmTotpSetup(setup.setupId, code, 'operator');
    expectReason(() => svc.confirmTotpSetup(setup.setupId, code, 'operator'), 'setup_expired');
    expectReason(() => svc.loginWithTotp(code), 'invalid_code');
  });

  it('keeps an unused recovery batch when an authenticator is re-bound', () => {
    const svc = service();
    const first = bind(svc);
    clock += 90;
    const setup = svc.beginTotpSetup('operator');
    const { recoveryCodes } = svc.confirmTotpSetup(setup.setupId, codeAt(setup.manualKey, clock), 'operator');
    expect(recoveryCodes).toBeNull();
    expect(svc.loginWithRecoveryCode(first.codes[0])).toBe('operator');
    clock += 30;
    expectReason(() => svc.loginWithTotp(codeAt(first.key, clock)), 'invalid_code');
  });

  it('refuses to bind without a persistent signing secret', () => {
    const svc = service({ secret: null });
    expect(svc.status().available).toBe(false);
    expectReason(() => svc.beginTotpSetup('operator'), 'unavailable');
  });
});

describe('authenticator sign-in', () => {
  it('accepts the current, previous and next step, and nothing further', () => {
    const svc = service();
    const { key } = bind(svc);
    clock += 300;
    expect(svc.loginWithTotp(codeAt(key, clock - 30))).toBe('operator');
    clock += 300;
    expect(svc.loginWithTotp(codeAt(key, clock + 30))).toBe('operator');
    clock += 300;
    expectReason(() => svc.loginWithTotp(codeAt(key, clock - 60)), 'invalid_code');
  });

  it('accepts each step once, also from a fresh service instance (restart)', () => {
    const svc = service();
    const { key } = bind(svc);
    clock += 60;
    const code = codeAt(key, clock);
    expect(svc.loginWithTotp(code)).toBe('operator');
    expectReason(() => svc.loginWithTotp(code), 'invalid_code');
    expectReason(() => service().loginWithTotp(code), 'invalid_code');
    expectReason(() => svc.loginWithTotp(codeAt(key, clock - 30)), 'invalid_code');
  });

  it('lets only one of two racing requests with the same code succeed', async () => {
    const svc = service();
    const { key } = bind(svc);
    clock += 60;
    const code = codeAt(key, clock);
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() => service().loginWithTotp(code)),
      Promise.resolve().then(() => service().loginWithTotp(code)),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  });

  it('refuses the stored secret after the signing secret changes or the row is tampered with', () => {
    const svc = service();
    const { key } = bind(svc);
    clock += 60;
    expectReason(() => service({ secret: crypto.randomBytes(32) }).loginWithTotp(codeAt(key, clock)), 'unavailable');
    expectReason(() => service({ secret: null }).loginWithTotp(codeAt(key, clock)), 'unavailable');
    expectReason(
      () => service({ origin: new URL('https://other.example.test') }).loginWithTotp(codeAt(key, clock)),
      'unavailable',
    );

    const row = getDb().prepare('SELECT secret_envelope FROM dashboard_totp').get() as { secret_envelope: string };
    const envelope = JSON.parse(row.secret_envelope) as { ct: string };
    const flipped = Buffer.from(envelope.ct, 'base64url');
    flipped[0] ^= 1;
    getDb()
      .prepare('UPDATE dashboard_totp SET secret_envelope = ?')
      .run(JSON.stringify({ ...envelope, ct: flipped.toString('base64url') }));
    expectReason(() => svc.loginWithTotp(codeAt(key, clock)), 'unavailable');
    expect(audit.some((a) => a.action === 'dashboard_totp.unreadable')).toBe(true);
  });

  it('is not configured before binding', () => {
    expectReason(() => service().loginWithTotp('123456'), 'not_configured');
  });
});

describe('recovery codes', () => {
  it('stores only digests and accepts each code once', () => {
    const svc = service();
    const { codes } = bind(svc);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){6}$/);
    const stored = JSON.stringify(getDb().prepare('SELECT * FROM dashboard_recovery_codes').all());
    for (const code of codes) expect(stored).not.toContain(normalizeRecoveryCode(code));

    expect(svc.loginWithRecoveryCode(codes[0].toLowerCase().replace(/-/g, ' '))).toBe('operator');
    expectReason(() => svc.loginWithRecoveryCode(codes[0]), 'invalid_code');
    expect(svc.status().recovery.unused).toBe(RECOVERY_CODE_COUNT - 1);
    expect(JSON.stringify(audit)).not.toContain(normalizeRecoveryCode(codes[0]));
  });

  it('lets only one of two racing requests consume a code', async () => {
    const svc = service();
    const { codes } = bind(svc);
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() => service().loginWithRecoveryCode(codes[1])),
      Promise.resolve().then(() => service().loginWithRecoveryCode(codes[1])),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
  });

  it('voids every earlier code when regenerated', () => {
    const svc = service();
    const { codes } = bind(svc);
    svc.loginWithRecoveryCode(codes[0]);
    const { recoveryCodes } = svc.regenerateRecoveryCodes('operator');
    expect(recoveryCodes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(recoveryCodes.some((code) => codes.includes(code))).toBe(false);
    expectReason(() => svc.loginWithRecoveryCode(codes[1]), 'invalid_code');
    expect(svc.loginWithRecoveryCode(recoveryCodes[0])).toBe('operator');
  });

  it('does not open across installations with a different user handle', () => {
    const svc = service();
    const { codes } = bind(svc);
    getDb().prepare('UPDATE dashboard_passkey_operator SET user_handle = ?').run('ab'.repeat(32));
    expectReason(() => svc.loginWithRecoveryCode(codes[0]), 'invalid_code');
  });

  it('normalizes lookalike characters', () => {
    expect(normalizeRecoveryCode('o1il-0000-0000-0000-0000-0000-0000')).toBe('0111000000000000000000000000');
    expect(normalizeRecoveryCode('UUUU-0000-0000-0000-0000-0000-0000')).toBeNull();
    expect(normalizeRecoveryCode('0000')).toBeNull();
  });
});

describe('shared failure limit', () => {
  it('locks both code kinds after five failures within five minutes, across restarts', () => {
    const svc = service();
    const { key, codes } = bind(svc);
    for (let i = 0; i < FAILURE_LIMIT - 1; i += 1) {
      clock += 10;
      expectReason(() => svc.loginWithTotp('000000'), 'invalid_code');
    }
    clock += 10;
    expectReason(() => svc.loginWithRecoveryCode('not-a-code'), 'invalid_code');

    expectReason(() => service().loginWithTotp(codeAt(key, clock)), 'rate_limited');
    expectReason(() => service().loginWithRecoveryCode(codes[0]), 'rate_limited');
    expect(svc.status().recovery.unused).toBe(RECOVERY_CODE_COUNT);

    clock += FAILURE_LOCK_SECONDS - 1;
    expectReason(() => svc.loginWithTotp('000000'), 'rate_limited');
    clock += 1;
    expect(svc.loginWithRecoveryCode(codes[0])).toBe('operator');
  });

  it('forgets failures that fall outside the window and after a success', () => {
    const svc = service();
    const { key } = bind(svc);
    for (let i = 0; i < FAILURE_LIMIT - 1; i += 1) expectReason(() => svc.loginWithTotp('000000'), 'invalid_code');
    clock += 5 * 60;
    expectReason(() => svc.loginWithTotp('000000'), 'invalid_code');
    expect(svc.loginWithTotp(codeAt(key, clock))).toBe('operator');
    for (let i = 0; i < FAILURE_LIMIT - 1; i += 1) expectReason(() => svc.loginWithTotp('000000'), 'invalid_code');
    clock += 30;
    expect(svc.loginWithTotp(codeAt(key, clock))).toBe('operator');
  });
});
