import { isRecord, isWriteConfirmation, passkeyFetch, readPasskeyResponse, type PasskeyOperation } from './passkeys';

export type CodeKind = 'totp' | 'recovery';

export async function loginWithCode(kind: CodeKind, code: string): Promise<void> {
  const response = await passkeyFetch(`/api/auth/${kind}/login`, 'codeLogin', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  await readPasskeyResponse(response, 'codeLogin', isWriteConfirmation);
}

export interface FallbackStatus {
  available: boolean;
  totp: { enabled: boolean; enabledAt: string | null };
  recovery: { unused: number };
}

function isFallbackStatus(value: unknown): value is FallbackStatus {
  return (
    isRecord(value) &&
    typeof value.available === 'boolean' &&
    isRecord(value.totp) &&
    typeof value.totp.enabled === 'boolean' &&
    (value.totp.enabledAt === null || typeof value.totp.enabledAt === 'string') &&
    isRecord(value.recovery) &&
    typeof value.recovery.unused === 'number' &&
    Number.isFinite(value.recovery.unused)
  );
}

export async function readFallbackStatus(): Promise<FallbackStatus> {
  const response = await passkeyFetch('/api/auth/fallbacks', 'fallbacks');
  return readPasskeyResponse(response, 'fallbacks', isFallbackStatus);
}

export interface TotpSetup {
  setupId: string;
  otpauthUri: string;
  manualKey: string;
  expiresAt: number;
}

function isTotpSetup(value: unknown): value is TotpSetup {
  return (
    isRecord(value) &&
    typeof value.setupId === 'string' &&
    typeof value.otpauthUri === 'string' &&
    value.otpauthUri.startsWith('otpauth://totp/') &&
    typeof value.manualKey === 'string' &&
    typeof value.expiresAt === 'number'
  );
}

function isCodeList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((code) => typeof code === 'string');
}

export type RecentAuthFetch = (path: string, init: RequestInit, operation: PasskeyOperation) => Promise<Response>;

const POST: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' };

export async function startTotpSetup(fetchRecent: RecentAuthFetch): Promise<TotpSetup> {
  const response = await fetchRecent('/api/auth/totp/setup', POST, 'totpSetup');
  return readPasskeyResponse(response, 'totpSetup', isTotpSetup);
}

export async function confirmTotpSetup(
  fetchRecent: RecentAuthFetch,
  setupId: string,
  code: string,
): Promise<string[] | null> {
  const response = await fetchRecent(
    '/api/auth/totp/confirm',
    { ...POST, body: JSON.stringify({ setupId, code }) },
    'totpSetup',
  );
  const body = await readPasskeyResponse(
    response,
    'totpSetup',
    (value): value is { ok: true; recoveryCodes: string[] | null } =>
      isWriteConfirmation(value) &&
      ((value as { recoveryCodes?: unknown }).recoveryCodes === null ||
        isCodeList((value as { recoveryCodes?: unknown }).recoveryCodes)),
  );
  return body.recoveryCodes;
}

export async function regenerateRecoveryCodes(fetchRecent: RecentAuthFetch): Promise<string[]> {
  const response = await fetchRecent('/api/auth/recovery/regenerate', POST, 'regenerate');
  const body = await readPasskeyResponse(
    response,
    'regenerate',
    (value): value is { ok: true; recoveryCodes: string[] } =>
      isWriteConfirmation(value) && isCodeList((value as { recoveryCodes?: unknown }).recoveryCodes),
  );
  return body.recoveryCodes;
}
