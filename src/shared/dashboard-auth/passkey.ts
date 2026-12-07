import crypto from 'crypto';

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

import { recordAuditEvent, type RecordAuditEventInput } from '../db/audit-events.js';
import {
  consumeWebAuthnChallenge,
  countDashboardPasskeys,
  deleteDashboardPasskey,
  getDashboardPasskey,
  getDashboardPasskeyUserHandle,
  insertDashboardPasskey,
  isWebAuthnChallengeUsable,
  listDashboardPasskeys,
  recordDashboardPasskeyUse,
  renameDashboardPasskey,
  storeWebAuthnChallenge,
} from '../db/dashboard-passkeys.js';

export const OPERATOR_USERNAME = 'operator';
export const CHALLENGE_TTL_SECONDS = 5 * 60;
export const ENROLL_CODE_TTL_SECONDS = 10 * 60;
const MAX_DEVICE_LABEL_LENGTH = 80;

export class PasskeyVerificationError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'PasskeyVerificationError';
  }
}

export interface PasskeySummary {
  credentialId: string;
  deviceLabel: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PasskeySyncState {
  rpId: string;
  userId: string;
  credentialIds: string[];
}

export interface EnrollmentLink {
  url: string;
  expiresAt: number;
}

export interface PasskeyRequestContext {
  clientIp?: string | null;
}

export interface PasskeyAuthenticator {
  readonly origin: string;
  hasPasskeys(): boolean;
  loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON>;
  verifyLogin(response: unknown, context?: PasskeyRequestContext): Promise<string>;
  registrationOptions(
    authorization: RegistrationAuthorization,
    context?: PasskeyRequestContext,
  ): Promise<PublicKeyCredentialCreationOptionsJSON>;
  verifyRegistration(
    authorization: RegistrationAuthorization,
    response: unknown,
    deviceLabel: string,
    context?: PasskeyRequestContext,
  ): Promise<PasskeySummary>;
  issueEnrollmentLink(actorId: string, context?: PasskeyRequestContext): EnrollmentLink;
  list(): PasskeySummary[];
  syncState(): PasskeySyncState;
  rename(credentialId: string, deviceLabel: string, actorId: string, context?: PasskeyRequestContext): boolean;
  remove(credentialId: string, actorId: string, context?: PasskeyRequestContext): boolean;
}

export type RegistrationAuthorization = { kind: 'session'; username: string } | { kind: 'enroll-code'; code: string };

export interface PasskeyServiceConfig {
  origin: URL;
  now?: () => number;
  recordAudit?: (input: RecordAuditEventInput) => void;
}

function digestEnrollCode(code: string): string {
  return crypto.createHash('sha256').update(code, 'utf8').digest('base64url');
}

function normalizeLabel(label: string): string {
  const trimmed = label.trim().slice(0, MAX_DEVICE_LABEL_LENGTH);
  return trimmed || 'Passkey';
}

function toSummary(passkey: {
  credentialId: string;
  deviceLabel: string;
  createdAt: string;
  lastUsedAt: string | null;
}): PasskeySummary {
  return {
    credentialId: passkey.credentialId,
    deviceLabel: passkey.deviceLabel,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
  };
}

export class PasskeyService implements PasskeyAuthenticator {
  readonly origin: string;
  private readonly rpId: string;
  private readonly now: () => number;
  private readonly audit: (input: RecordAuditEventInput) => void;

  constructor(config: PasskeyServiceConfig) {
    this.origin = config.origin.origin;
    this.rpId = config.origin.hostname;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.audit = config.recordAudit ?? recordAuditEvent;
  }

  private writeAudit(
    action: string,
    status: RecordAuditEventInput['status'],
    actorId: string,
    metadata: Record<string, unknown> | undefined,
    targetId: string | undefined,
    context: PasskeyRequestContext | undefined,
  ): void {
    if (context?.clientIp) metadata = { ...metadata, clientIp: context.clientIp };
    this.audit({
      actorKind: 'user',
      actorId,
      action,
      status,
      targetKind: 'dashboard_passkey',
      targetId: targetId ?? null,
      metadata,
      redactionLevel: 'secret-redacted',
    });
  }

  hasPasskeys(): boolean {
    return countDashboardPasskeys() > 0;
  }

  async loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const options = await generateAuthenticationOptions({ rpID: this.rpId, userVerification: 'required' });
    const nowSeconds = this.now();
    storeWebAuthnChallenge(options.challenge, 'login', nowSeconds + CHALLENGE_TTL_SECONDS, nowSeconds);
    return options;
  }

  async verifyLogin(response: unknown, context?: PasskeyRequestContext): Promise<string> {
    const body = response as AuthenticationResponseJSON;
    const credentialId = typeof body?.id === 'string' ? body.id : '';
    const passkey = credentialId ? getDashboardPasskey(credentialId) : null;
    if (!passkey) {
      this.writeAudit(
        'dashboard_passkey.login_failed',
        'failed',
        '(unknown)',
        { reason: 'unknown_credential' },
        undefined,
        context,
      );
      throw new PasskeyVerificationError('unknown_credential');
    }

    const nowSeconds = this.now();
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: body,
        expectedChallenge: (challenge) => consumeWebAuthnChallenge(challenge, 'login', nowSeconds),
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
        credential: {
          id: passkey.credentialId,
          publicKey: passkey.publicKey,
          counter: passkey.signCount,
          transports: passkey.transports,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const action = /counter/i.test(message)
        ? 'dashboard_passkey.counter_regression'
        : 'dashboard_passkey.login_failed';
      this.writeAudit(action, 'failed', OPERATOR_USERNAME, { reason: message }, passkey.credentialId, context);
      throw new PasskeyVerificationError('verification_failed');
    }
    if (!verification.verified) {
      this.writeAudit(
        'dashboard_passkey.login_failed',
        'failed',
        OPERATOR_USERNAME,
        { reason: 'not_verified' },
        passkey.credentialId,
        context,
      );
      throw new PasskeyVerificationError('verification_failed');
    }

    recordDashboardPasskeyUse(
      passkey.credentialId,
      verification.authenticationInfo.newCounter,
      new Date(nowSeconds * 1000).toISOString(),
    );
    this.writeAudit(
      'dashboard_passkey.login',
      'succeeded',
      OPERATOR_USERNAME,
      undefined,
      passkey.credentialId,
      context,
    );
    return OPERATOR_USERNAME;
  }

  private assertRegistrationAllowed(
    authorization: RegistrationAuthorization,
    nowSeconds: number,
    context: PasskeyRequestContext | undefined,
  ): void {
    if (authorization.kind === 'session') return;
    if (!isWebAuthnChallengeUsable(digestEnrollCode(authorization.code), 'enroll', nowSeconds)) {
      this.writeAudit(
        'dashboard_passkey.register_failed',
        'rejected',
        '(enroll-code)',
        { reason: 'invalid_enroll_code' },
        undefined,
        context,
      );
      throw new PasskeyVerificationError('invalid_enroll_code');
    }
  }

  async registrationOptions(
    authorization: RegistrationAuthorization,
    context?: PasskeyRequestContext,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const nowSeconds = this.now();
    this.assertRegistrationAllowed(authorization, nowSeconds, context);
    const options = await generateRegistrationOptions({
      rpName: 'NanoClaw',
      rpID: this.rpId,
      userName: OPERATOR_USERNAME,
      userID: Buffer.from(getDashboardPasskeyUserHandle(), 'hex'),
      attestationType: 'none',
      excludeCredentials: listDashboardPasskeys().map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    storeWebAuthnChallenge(options.challenge, 'register', nowSeconds + CHALLENGE_TTL_SECONDS, nowSeconds);
    return options;
  }

  async verifyRegistration(
    authorization: RegistrationAuthorization,
    response: unknown,
    deviceLabel: string,
    context?: PasskeyRequestContext,
  ): Promise<PasskeySummary> {
    const nowSeconds = this.now();
    this.assertRegistrationAllowed(authorization, nowSeconds, context);
    const actorId = authorization.kind === 'session' ? authorization.username : '(enroll-code)';

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: (challenge) => consumeWebAuthnChallenge(challenge, 'register', nowSeconds),
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
      });
    } catch (err) {
      this.writeAudit(
        'dashboard_passkey.register_failed',
        'failed',
        actorId,
        { reason: err instanceof Error ? err.message : String(err) },
        undefined,
        context,
      );
      throw new PasskeyVerificationError('verification_failed');
    }
    if (!verification.verified) {
      this.writeAudit(
        'dashboard_passkey.register_failed',
        'failed',
        actorId,
        { reason: 'not_verified' },
        undefined,
        context,
      );
      throw new PasskeyVerificationError('verification_failed');
    }

    if (
      authorization.kind === 'enroll-code' &&
      !consumeWebAuthnChallenge(digestEnrollCode(authorization.code), 'enroll', nowSeconds)
    ) {
      this.writeAudit(
        'dashboard_passkey.register_failed',
        'rejected',
        actorId,
        { reason: 'invalid_enroll_code' },
        undefined,
        context,
      );
      throw new PasskeyVerificationError('invalid_enroll_code');
    }

    const { credential } = verification.registrationInfo;
    const passkey = {
      credentialId: credential.id,
      publicKey: credential.publicKey,
      signCount: credential.counter,
      transports: credential.transports ?? [],
      deviceLabel: normalizeLabel(deviceLabel),
      createdAt: new Date(nowSeconds * 1000).toISOString(),
    };
    insertDashboardPasskey(passkey);
    this.writeAudit(
      'dashboard_passkey.registered',
      'succeeded',
      actorId,
      { deviceLabel: passkey.deviceLabel },
      passkey.credentialId,
      context,
    );
    return toSummary({ ...passkey, lastUsedAt: null });
  }

  issueEnrollmentLink(actorId: string, context?: PasskeyRequestContext): EnrollmentLink {
    const code = crypto.randomBytes(32).toString('base64url');
    const nowSeconds = this.now();
    const expiresAt = nowSeconds + ENROLL_CODE_TTL_SECONDS;
    storeWebAuthnChallenge(digestEnrollCode(code), 'enroll', expiresAt, nowSeconds);
    this.writeAudit('dashboard_passkey.enroll_link_issued', 'succeeded', actorId, { expiresAt }, undefined, context);
    return { url: `${this.origin}/runtime/passkey/enroll#${code}`, expiresAt };
  }

  list(): PasskeySummary[] {
    return listDashboardPasskeys().map(toSummary);
  }

  syncState(): PasskeySyncState {
    return {
      rpId: this.rpId,
      userId: Buffer.from(getDashboardPasskeyUserHandle(), 'hex').toString('base64url'),
      credentialIds: listDashboardPasskeys().map((p) => p.credentialId),
    };
  }

  rename(credentialId: string, deviceLabel: string, actorId: string, context?: PasskeyRequestContext): boolean {
    const renamed = renameDashboardPasskey(credentialId, normalizeLabel(deviceLabel));
    if (renamed) this.writeAudit('dashboard_passkey.renamed', 'succeeded', actorId, undefined, credentialId, context);
    return renamed;
  }

  remove(credentialId: string, actorId: string, context?: PasskeyRequestContext): boolean {
    const removed = deleteDashboardPasskey(credentialId);
    if (removed) this.writeAudit('dashboard_passkey.removed', 'succeeded', actorId, undefined, credentialId, context);
    return removed;
  }
}
