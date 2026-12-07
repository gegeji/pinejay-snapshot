import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let challengeSeq = 0;
vi.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: vi.fn(async () => ({ challenge: `login-${++challengeSeq}` })),
  generateRegistrationOptions: vi.fn(async () => ({ challenge: `register-${++challengeSeq}` })),
  verifyAuthenticationResponse: vi.fn(
    async (opts: {
      response: { challenge: string; counter?: number };
      expectedChallenge: (c: string) => boolean;
      credential: { counter: number };
    }) => {
      if (!opts.expectedChallenge(opts.response.challenge))
        throw new Error('Unexpected authentication response challenge');
      const counter = opts.response.counter ?? 0;
      if ((counter > 0 || opts.credential.counter > 0) && counter <= opts.credential.counter) {
        throw new Error(`Response counter value ${counter} was lower than expected ${opts.credential.counter}`);
      }
      return { verified: true, authenticationInfo: { newCounter: counter } };
    },
  ),
  verifyRegistrationResponse: vi.fn(
    async (opts: { response: { challenge: string; id: string }; expectedChallenge: (c: string) => boolean }) => {
      if (!opts.expectedChallenge(opts.response.challenge))
        throw new Error('Unexpected registration response challenge');
      return {
        verified: true,
        registrationInfo: {
          credential: {
            id: opts.response.id,
            publicKey: new Uint8Array([1, 2, 3]),
            counter: 0,
            transports: ['internal'],
          },
        },
      };
    },
  ),
}));

import { closeDb } from '../db/connection.js';
import type { RecordAuditEventInput } from '../db/audit-events.js';
import { PasskeyService, PasskeyVerificationError } from './passkey.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

let clock = 1_800_000_000;
let audit: RecordAuditEventInput[] = [];

function makeService(): PasskeyService {
  return new PasskeyService({
    origin: new URL('https://nano.example.test'),
    now: () => clock,
    recordAudit: (input) => audit.push(input),
  });
}

function enrollCodeFrom(url: string): string {
  return url.slice(url.indexOf('#') + 1);
}

async function registerDevice(service: PasskeyService, id = 'cred-1'): Promise<void> {
  const code = enrollCodeFrom(service.issueEnrollmentLink('local-operator').url);
  const authorization = { kind: 'enroll-code', code } as const;
  const { challenge } = await service.registrationOptions(authorization);
  await service.verifyRegistration(authorization, { id, challenge }, 'MacBook');
}

beforeEach(() => {
  initMigratedTestDb();
  clock = 1_800_000_000;
  audit = [];
});

afterEach(() => {
  closeDb();
});

describe('PasskeyService registration', () => {
  it('registers a device with a one-time enrollment link and then refuses to reuse the link', async () => {
    const service = makeService();
    const link = service.issueEnrollmentLink('local-operator');
    expect(link.url).toMatch(/^https:\/\/nano\.example\.test\/runtime\/passkey\/enroll#[A-Za-z0-9_-]{43}$/);
    const authorization = { kind: 'enroll-code', code: enrollCodeFrom(link.url) } as const;

    const { challenge } = await service.registrationOptions(authorization);
    const device = await service.verifyRegistration(authorization, { id: 'cred-1', challenge }, '  MacBook  ');
    expect(device).toMatchObject({ credentialId: 'cred-1', deviceLabel: 'MacBook' });
    expect(service.hasPasskeys()).toBe(true);
    expect(audit.map((a) => a.action)).toContain('dashboard_passkey.registered');

    await expect(service.registrationOptions(authorization)).rejects.toMatchObject({ reason: 'invalid_enroll_code' });
  });

  it('keeps the enrollment code usable when the authenticator step fails', async () => {
    const service = makeService();
    const authorization = {
      kind: 'enroll-code',
      code: enrollCodeFrom(service.issueEnrollmentLink('local-operator').url),
    } as const;
    await service.registrationOptions(authorization);
    await expect(
      service.verifyRegistration(authorization, { id: 'cred-1', challenge: 'other' }, 'MacBook'),
    ).rejects.toBeInstanceOf(PasskeyVerificationError);
    expect(service.hasPasskeys()).toBe(false);

    const { challenge } = await service.registrationOptions(authorization);
    await service.verifyRegistration(authorization, { id: 'cred-1', challenge }, 'MacBook');
    expect(service.hasPasskeys()).toBe(true);
  });

  it('rejects unknown and expired enrollment codes', async () => {
    const service = makeService();
    await expect(service.registrationOptions({ kind: 'enroll-code', code: 'guess' })).rejects.toMatchObject({
      reason: 'invalid_enroll_code',
    });
    const code = enrollCodeFrom(service.issueEnrollmentLink('local-operator').url);
    clock += 10 * 60 + 1;
    await expect(service.registrationOptions({ kind: 'enroll-code', code })).rejects.toMatchObject({
      reason: 'invalid_enroll_code',
    });
  });
});

describe('PasskeyService login', () => {
  it('logs in once per challenge and records the new signature counter', async () => {
    const service = makeService();
    await registerDevice(service);
    audit = [];

    const { challenge } = await service.loginOptions();
    await expect(service.verifyLogin({ id: 'cred-1', challenge, counter: 5 })).resolves.toBe('operator');
    expect(service.list()[0].lastUsedAt).not.toBeNull();
    expect(audit.map((a) => a.action)).toEqual(['dashboard_passkey.login']);

    await expect(service.verifyLogin({ id: 'cred-1', challenge, counter: 6 })).rejects.toBeInstanceOf(
      PasskeyVerificationError,
    );
  });

  it('audits a counter that does not advance separately from ordinary failures', async () => {
    const service = makeService();
    await registerDevice(service);
    const first = await service.loginOptions();
    await service.verifyLogin({ id: 'cred-1', challenge: first.challenge, counter: 5 });
    audit = [];

    const second = await service.loginOptions();
    await expect(service.verifyLogin({ id: 'cred-1', challenge: second.challenge, counter: 5 })).rejects.toBeInstanceOf(
      PasskeyVerificationError,
    );
    expect(audit.map((a) => a.action)).toEqual(['dashboard_passkey.counter_regression']);
  });

  it('rejects an unknown credential', async () => {
    const service = makeService();
    const { challenge } = await service.loginOptions();
    await expect(service.verifyLogin({ id: 'nope', challenge })).rejects.toMatchObject({
      reason: 'unknown_credential',
    });
  });

  it('expires login challenges', async () => {
    const service = makeService();
    await registerDevice(service);
    const { challenge } = await service.loginOptions();
    clock += 5 * 60 + 1;
    await expect(service.verifyLogin({ id: 'cred-1', challenge })).rejects.toBeInstanceOf(PasskeyVerificationError);
  });
});

describe('PasskeyService device management', () => {
  it('renames and removes devices with audit records', async () => {
    const service = makeService();
    await registerDevice(service);
    expect(service.rename('cred-1', 'iPhone', 'operator')).toBe(true);
    expect(service.list()[0].deviceLabel).toBe('iPhone');
    expect(service.remove('cred-1', 'operator')).toBe(true);
    expect(service.remove('cred-1', 'operator')).toBe(false);
    expect(service.hasPasskeys()).toBe(false);
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['dashboard_passkey.renamed', 'dashboard_passkey.removed']),
    );
  });
});
