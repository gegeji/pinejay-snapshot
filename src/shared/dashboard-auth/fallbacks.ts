import crypto from 'crypto';

import { recordAuditEvent, type RecordAuditEventInput } from '../db/audit-events.js';
import {
  claimDashboardTotpStep,
  clearDashboardAuthFailures,
  consumeDashboardRecoveryCode,
  countUnusedDashboardRecoveryCodes,
  getDashboardAuthFailures,
  getDashboardTotp,
  getDashboardTotpPending,
  promoteDashboardTotpPending,
  recordDashboardAuthFailure,
  replaceDashboardRecoveryCodes,
  storeDashboardTotpPending,
} from '../db/dashboard-auth-fallbacks.js';
import { getDashboardPasskeyUserHandle } from '../db/dashboard-passkeys.js';
import { OPERATOR_USERNAME, type PasskeyRequestContext } from './passkey.js';
import { TOTP_SECRET_BYTES, groupedBase32, matchTotpStep, otpauthUri } from './totp.js';

export const TOTP_SETUP_TTL_SECONDS = 10 * 60;
export const RECOVERY_CODE_COUNT = 10;
export const FAILURE_WINDOW_SECONDS = 5 * 60;
export const FAILURE_LIMIT = 5;
export const FAILURE_LOCK_SECONDS = 5 * 60;

const TOTP_ISSUER = 'NanoClaw';
const ENVELOPE_INFO = 'nanoclaw/dashboard-auth/totp-secret/v1';
const RECOVERY_DIGEST_DOMAIN = 'nanoclaw/dashboard-auth/recovery-code/v1';
const RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RECOVERY_CODE_CHARS = 28;

export type FallbackFailureReason =
  'invalid_code' | 'rate_limited' | 'not_configured' | 'unavailable' | 'setup_expired';

export class FallbackAuthError extends Error {
  constructor(readonly reason: FallbackFailureReason) {
    super(reason);
    this.name = 'FallbackAuthError';
  }
}

export interface FallbackStatus {
  available: boolean;
  totp: { enabled: boolean; enabledAt: string | null };
  recovery: { unused: number };
}

export interface TotpSetup {
  setupId: string;
  otpauthUri: string;
  manualKey: string;
  expiresAt: number;
}

export interface FallbackAuthenticator {
  hasTotp(): boolean;
  hasRecoveryCodes(): boolean;
  status(): FallbackStatus;
  loginWithTotp(code: string, context?: PasskeyRequestContext): string;
  loginWithRecoveryCode(code: string, context?: PasskeyRequestContext): string;
  beginTotpSetup(actorId: string, context?: PasskeyRequestContext): TotpSetup;
  confirmTotpSetup(
    setupId: string,
    code: string,
    actorId: string,
    context?: PasskeyRequestContext,
  ): { recoveryCodes: string[] | null };
  regenerateRecoveryCodes(actorId: string, context?: PasskeyRequestContext): { recoveryCodes: string[] };
}

export interface FallbackServiceConfig {
  origin: URL;
  persistentSecret: Buffer | null;
  now?: () => number;
  recordAudit?: (input: RecordAuditEventInput) => void;
}

interface Envelope {
  v: 1;
  salt: string;
  nonce: string;
  ct: string;
  tag: string;
}

export function normalizeRecoveryCode(input: string): string | null {
  const compact = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (compact.length !== RECOVERY_CODE_CHARS) return null;
  for (const char of compact) if (!RECOVERY_ALPHABET.includes(char)) return null;
  return compact;
}

function formatRecoveryCode(compact: string): string {
  return compact.replace(/(.{4})(?=.)/g, '$1-');
}

function randomRecoveryCode(): string {
  let compact = '';
  for (let i = 0; i < RECOVERY_CODE_CHARS; i += 1) compact += RECOVERY_ALPHABET[crypto.randomInt(32)];
  return compact;
}

export class FallbackService implements FallbackAuthenticator {
  private readonly rpId: string;
  private readonly secret: Buffer | null;
  private readonly now: () => number;
  private readonly audit: (input: RecordAuditEventInput) => void;

  constructor(config: FallbackServiceConfig) {
    this.rpId = config.origin.hostname;
    this.secret = config.persistentSecret;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.audit = config.recordAudit ?? recordAuditEvent;
  }

  private writeAudit(
    targetKind: 'dashboard_totp' | 'dashboard_recovery_code',
    action: string,
    status: RecordAuditEventInput['status'],
    actorId: string,
    metadata: Record<string, unknown> | undefined,
    context: PasskeyRequestContext | undefined,
  ): void {
    if (context?.clientIp) metadata = { ...metadata, clientIp: context.clientIp };
    this.audit({
      actorKind: 'user',
      actorId,
      action,
      status,
      targetKind,
      targetId: null,
      metadata,
      redactionLevel: 'secret-redacted',
    });
  }

  private associatedData(): Buffer {
    return Buffer.from(`${this.rpId}\0${getDashboardPasskeyUserHandle()}`, 'utf8');
  }

  private deriveKey(salt: Buffer): Buffer {
    if (!this.secret) throw new FallbackAuthError('unavailable');
    return Buffer.from(crypto.hkdfSync('sha256', this.secret, salt, ENVELOPE_INFO, 32));
  }

  private seal(plaintext: Buffer): string {
    const salt = crypto.randomBytes(16);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.deriveKey(salt), nonce);
    cipher.setAAD(this.associatedData());
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const envelope: Envelope = {
      v: 1,
      salt: salt.toString('base64url'),
      nonce: nonce.toString('base64url'),
      ct: ct.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
    };
    return JSON.stringify(envelope);
  }

  private open(sealed: string): Buffer | null {
    try {
      const envelope = JSON.parse(sealed) as Envelope;
      if (envelope.v !== 1) return null;
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        this.deriveKey(Buffer.from(envelope.salt, 'base64url')),
        Buffer.from(envelope.nonce, 'base64url'),
      );
      decipher.setAAD(this.associatedData());
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(envelope.ct, 'base64url')), decipher.final()]);
    } catch {
      return null;
    }
  }

  private recoveryDigest(compact: string): string {
    return crypto
      .createHash('sha256')
      .update(`${RECOVERY_DIGEST_DOMAIN}\0${getDashboardPasskeyUserHandle()}\0${compact}`, 'utf8')
      .digest('hex');
  }

  private newRecoveryBatch(): { batchId: string; codes: string[]; digests: string[] } {
    const compact = Array.from({ length: RECOVERY_CODE_COUNT }, randomRecoveryCode);
    return {
      batchId: crypto.randomUUID(),
      codes: compact.map(formatRecoveryCode),
      digests: compact.map((code) => this.recoveryDigest(code)),
    };
  }

  hasTotp(): boolean {
    return getDashboardTotp() !== null;
  }

  hasRecoveryCodes(): boolean {
    return countUnusedDashboardRecoveryCodes() > 0;
  }

  status(): FallbackStatus {
    const totp = getDashboardTotp();
    return {
      available: this.secret !== null,
      totp: { enabled: totp !== null, enabledAt: totp?.enabledAt ?? null },
      recovery: { unused: countUnusedDashboardRecoveryCodes() },
    };
  }

  private assertNotLocked(
    targetKind: 'dashboard_totp' | 'dashboard_recovery_code',
    context: PasskeyRequestContext | undefined,
  ): void {
    if (getDashboardAuthFailures().lockedUntil > this.now()) {
      this.writeAudit(
        targetKind,
        `${targetKind}.login_failed`,
        'rejected',
        '(unknown)',
        { reason: 'rate_limited' },
        context,
      );
      throw new FallbackAuthError('rate_limited');
    }
  }

  private fail(
    targetKind: 'dashboard_totp' | 'dashboard_recovery_code',
    reason: string,
    context: PasskeyRequestContext | undefined,
  ): never {
    recordDashboardAuthFailure(this.now(), FAILURE_WINDOW_SECONDS, FAILURE_LIMIT, FAILURE_LOCK_SECONDS);
    this.writeAudit(targetKind, `${targetKind}.login_failed`, 'failed', '(unknown)', { reason }, context);
    throw new FallbackAuthError('invalid_code');
  }

  loginWithTotp(code: string, context?: PasskeyRequestContext): string {
    const totp = getDashboardTotp();
    if (!totp) throw new FallbackAuthError('not_configured');
    this.assertNotLocked('dashboard_totp', context);
    const secret = this.secret ? this.open(totp.secretEnvelope) : null;
    if (!secret) {
      this.writeAudit('dashboard_totp', 'dashboard_totp.unreadable', 'failed', '(unknown)', undefined, context);
      throw new FallbackAuthError('unavailable');
    }
    const step = matchTotpStep(secret, code, this.now());
    if (step === null) this.fail('dashboard_totp', 'invalid_code', context);
    if (!claimDashboardTotpStep(step)) this.fail('dashboard_totp', 'replayed', context);
    clearDashboardAuthFailures();
    this.writeAudit('dashboard_totp', 'dashboard_totp.login', 'succeeded', OPERATOR_USERNAME, undefined, context);
    return OPERATOR_USERNAME;
  }

  loginWithRecoveryCode(code: string, context?: PasskeyRequestContext): string {
    if (!this.hasRecoveryCodes()) throw new FallbackAuthError('not_configured');
    this.assertNotLocked('dashboard_recovery_code', context);
    const compact = normalizeRecoveryCode(code);
    if (!compact) this.fail('dashboard_recovery_code', 'malformed', context);
    const usedAt = new Date(this.now() * 1000).toISOString();
    if (!consumeDashboardRecoveryCode(this.recoveryDigest(compact), usedAt)) {
      this.fail('dashboard_recovery_code', 'invalid_code', context);
    }
    clearDashboardAuthFailures();
    this.writeAudit(
      'dashboard_recovery_code',
      'dashboard_recovery_code.login',
      'succeeded',
      OPERATOR_USERNAME,
      { remaining: countUnusedDashboardRecoveryCodes() },
      context,
    );
    return OPERATOR_USERNAME;
  }

  beginTotpSetup(actorId: string, context?: PasskeyRequestContext): TotpSetup {
    if (!this.secret) throw new FallbackAuthError('unavailable');
    const secret = crypto.randomBytes(TOTP_SECRET_BYTES);
    const nowSeconds = this.now();
    const setup = { setupId: crypto.randomUUID(), expiresAt: nowSeconds + TOTP_SETUP_TTL_SECONDS };
    storeDashboardTotpPending({ ...setup, secretEnvelope: this.seal(secret) });
    this.writeAudit(
      'dashboard_totp',
      'dashboard_totp.setup_started',
      'succeeded',
      actorId,
      { expiresAt: setup.expiresAt },
      context,
    );
    return {
      ...setup,
      otpauthUri: otpauthUri({ secret, issuer: TOTP_ISSUER, account: this.rpId }),
      manualKey: groupedBase32(secret),
    };
  }

  confirmTotpSetup(
    setupId: string,
    code: string,
    actorId: string,
    context?: PasskeyRequestContext,
  ): { recoveryCodes: string[] | null } {
    if (!this.secret) throw new FallbackAuthError('unavailable');
    const nowSeconds = this.now();
    const pending = getDashboardTotpPending(nowSeconds);
    if (!pending || pending.setupId !== setupId) {
      this.writeAudit(
        'dashboard_totp',
        'dashboard_totp.setup_failed',
        'rejected',
        actorId,
        { reason: 'setup_expired' },
        context,
      );
      throw new FallbackAuthError('setup_expired');
    }
    const secret = this.open(pending.secretEnvelope);
    const step = secret ? matchTotpStep(secret, code, nowSeconds) : null;
    if (step === null) {
      this.writeAudit(
        'dashboard_totp',
        'dashboard_totp.setup_failed',
        'failed',
        actorId,
        { reason: 'invalid_code' },
        context,
      );
      throw new FallbackAuthError('invalid_code');
    }
    let batch: ReturnType<FallbackService['newRecoveryBatch']> | null = null;
    const result = promoteDashboardTotpPending({
      setupId,
      secretEnvelope: pending.secretEnvelope,
      usedStep: step,
      enabledAt: new Date(nowSeconds * 1000).toISOString(),
      nowSeconds,
      firstCodeDigests: () => {
        batch = this.newRecoveryBatch();
        return { batchId: batch.batchId, digests: batch.digests };
      },
    });
    if (!result.promoted) {
      this.writeAudit(
        'dashboard_totp',
        'dashboard_totp.setup_failed',
        'rejected',
        actorId,
        { reason: 'setup_expired' },
        context,
      );
      throw new FallbackAuthError('setup_expired');
    }
    this.writeAudit(
      'dashboard_totp',
      'dashboard_totp.enabled',
      'succeeded',
      actorId,
      { recoveryCodesIssued: result.codesIssued },
      context,
    );
    const issued = batch as ReturnType<FallbackService['newRecoveryBatch']> | null;
    return { recoveryCodes: result.codesIssued && issued ? issued.codes : null };
  }

  regenerateRecoveryCodes(actorId: string, context?: PasskeyRequestContext): { recoveryCodes: string[] } {
    const batch = this.newRecoveryBatch();
    replaceDashboardRecoveryCodes(batch.batchId, batch.digests, new Date(this.now() * 1000).toISOString());
    this.writeAudit(
      'dashboard_recovery_code',
      'dashboard_recovery_code.regenerated',
      'succeeded',
      actorId,
      { count: batch.codes.length },
      context,
    );
    return { recoveryCodes: batch.codes };
  }
}
