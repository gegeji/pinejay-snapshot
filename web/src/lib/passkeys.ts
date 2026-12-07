import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

import { apiFetch } from './apiFetch.js';

import { productFailure, parseProductFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError } from './apiError';

export type PasskeyErrorCode =
  'invalid_passkey' | 'rate_limited' | 'not_configured' | 'cancelled' | 'invalid_enroll_code' | 'unknown';
const compatibilityCodes = {
  invalid_passkey: 'passkey_verification_failed',
  rate_limited: 'passkey_rate_limited',
  not_configured: 'passkey_not_configured',
  cancelled: 'passkey_incomplete',
  invalid_enroll_code: 'passkey_invalid_enroll_code',
  unknown: 'request_failed',
} as const;
export class PasskeyError extends Error {
  readonly failure: ProductFailure;
  constructor(
    readonly code: PasskeyErrorCode,
    readonly detail?: string,
  ) {
    super(code);
    this.name = 'PasskeyError';
    this.failure = productFailure(compatibilityCodes[code], {});
  }
}
const sdkDiagnostics = new WeakMap<Error, string>();
const sdkSources = new WeakSet<Error>();
function sdkFailure(error: unknown): PasskeyError {
  const sdkException = error instanceof Error || error instanceof DOMException;
  const incomplete = sdkException && (error.name === 'NotAllowedError' || error.name === 'AbortError');
  const failure = new PasskeyError(incomplete ? 'cancelled' : 'unknown');
  sdkSources.add(failure);
  if (sdkException && error.message) sdkDiagnostics.set(failure, error.message);
  return failure;
}
export interface PasskeyPresentation {
  failure: ProductFailure;
  diagnostic?: string;
}
export type PasskeyOperation =
  | 'login'
  | 'register'
  | 'list'
  | 'link'
  | 'remove'
  | 'rename'
  | 'session'
  | 'logout'
  | 'codeLogin'
  | 'fallbacks'
  | 'totpSetup'
  | 'regenerate';
const operationCodes = {
  codeLogin: 'auth_code_login_failed',
  fallbacks: 'auth_fallback_status_failed',
  totpSetup: 'auth_totp_setup_failed',
  regenerate: 'auth_recovery_regenerate_failed',
  login: 'passkey_login_failed',
  register: 'passkey_registration_failed',
  list: 'passkey_list_failed',
  link: 'passkey_enroll_link_failed',
  remove: 'passkey_remove_failed',
  rename: 'passkey_rename_failed',
  session: 'auth_session_check_failed',
  logout: 'auth_logout_failed',
} as const;
export function passkeyPresentation(error: unknown, operation: PasskeyOperation): PasskeyPresentation {
  if (error instanceof PasskeyError)
    return {
      failure:
        error.code === 'unknown'
          ? productFailure(sdkSources.has(error) ? 'passkey_sdk_failed' : operationCodes[operation], {})
          : error.failure,
      diagnostic: sdkDiagnostics.get(error),
    };
  return { failure: error instanceof ApiError ? error.failure : productFailure(operationCodes[operation], {}) };
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const legacyFailures = {
  host_not_allowed: [403, 'auth_host_not_allowed'],
  origin_not_allowed: [403, 'auth_origin_not_allowed'],
  invalid_loopback_token: [403, 'auth_loopback_token_invalid'],
  method_not_allowed: [405, 'request_method_not_allowed'],
  unauthenticated: [401, 'auth_unauthenticated'],
  reauth_required: [403, 'auth_reauth_required'],
  dashboard_passkey_not_configured: [503, 'passkey_not_configured'],
  too_many_requests: [429, 'passkey_rate_limited'],
  invalid_enroll_code: [403, 'passkey_invalid_enroll_code'],
  invalid_passkey: [401, 'passkey_verification_failed'],
  public_listener_not_configured: [409, 'passkey_management_unavailable'],
  invalid_body: [400, 'passkey_invalid_request'],
} as const;
function legacyFailure(status: number, body: unknown, operation: PasskeyOperation): ProductFailure {
  const legacy = isRecord(body) && typeof body.error === 'string' ? body.error : '';
  const shared = ['host_not_allowed', 'origin_not_allowed', 'invalid_loopback_token', 'method_not_allowed'];
  const allowedByOperation: Record<PasskeyOperation, readonly string[]> = {
    login: ['dashboard_passkey_not_configured', 'too_many_requests', 'invalid_passkey'],
    register: ['unauthenticated', 'reauth_required', 'too_many_requests', 'invalid_enroll_code', 'invalid_passkey'],
    list: ['unauthenticated', 'dashboard_passkey_not_configured', 'public_listener_not_configured'],
    link: ['unauthenticated', 'dashboard_passkey_not_configured', 'public_listener_not_configured', 'reauth_required'],
    remove: [
      'unauthenticated',
      'dashboard_passkey_not_configured',
      'public_listener_not_configured',
      'reauth_required',
    ],
    rename: ['unauthenticated', 'dashboard_passkey_not_configured', 'public_listener_not_configured', 'invalid_body'],
    session: [],
    logout: [],
    codeLogin: [],
    fallbacks: [],
    totpSetup: [],
    regenerate: [],
  };
  const allowed = shared.includes(legacy) || allowedByOperation[operation].includes(legacy);
  const mapped = legacyFailures[legacy as keyof typeof legacyFailures];
  if (allowed && mapped && mapped[0] === status) return productFailure(mapped[1], {});
  if (status === 405 && (operation === 'session' || operation === 'logout'))
    return productFailure('request_method_not_allowed', {});
  if (legacy === 'not_found' && status === 404)
    return productFailure(
      operation === 'remove' || operation === 'rename' ? 'passkey_not_found' : 'request_not_found',
      {},
    );
  return productFailure(operationCodes[operation], {});
}
export async function readPasskeyResponse<T>(
  response: Response,
  operation: PasskeyOperation,
  valid: (value: unknown) => value is T,
): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    if (!response.ok) throw new ApiError(response.status, legacyFailure(response.status, null, operation));
    throw new ApiError(
      response.status,
      productFailure(
        operation === 'session'
          ? 'auth_invalid_session_response'
          : operation === 'logout'
            ? 'auth_logout_failed'
            : 'passkey_invalid_response',
        {},
      ),
    );
  }
  if (!response.ok || (isRecord(body) && body.ok === false)) {
    const failure = isRecord(body) ? parseProductFailure({ code: body.errorCode, message: body.errorMessage }) : null;
    throw new ApiError(response.status, failure ?? legacyFailure(response.status, body, operation));
  }
  if (!valid(body))
    throw new ApiError(
      response.status,
      productFailure(
        operation === 'session'
          ? 'auth_invalid_session_response'
          : operation === 'logout'
            ? 'auth_logout_failed'
            : 'passkey_invalid_response',
        {},
      ),
    );
  return body;
}
export function isWriteConfirmation(value: unknown): value is { ok: true } {
  return isRecord(value) && value.ok === true;
}
export async function passkeyFetch(path: string, operation: PasskeyOperation, init?: RequestInit): Promise<Response> {
  try {
    return await apiFetch(path, init);
  } catch {
    throw new ApiError(
      null,
      productFailure(
        operation === 'logout' || operation === 'session' ? operationCodes[operation] : 'passkey_network_failed',
        {},
      ),
    );
  }
}
export function isTelegramInAppBrowser(): boolean {
  return 'TelegramWebviewProxy' in window;
}

function isIOS(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export function safariUrlFor(href: string): string | null {
  return isIOS() && /^https?:\/\//.test(href) ? `x-safari-${href}` : null;
}

async function post(path: string, operation: 'login' | 'register', options: boolean, body?: unknown): Promise<unknown> {
  const response = await passkeyFetch(path, operation, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return readPasskeyResponse(
    response,
    operation,
    options
      ? (value): value is Record<string, unknown> => isRecord(value) && typeof value.challenge === 'string'
      : isWriteConfirmation,
  );
}

const DEFAULT_PASSKEY_KEY = 'nanoclaw-passkey-default';

export function rememberedPasskey(): string | null {
  try {
    return window.localStorage.getItem(DEFAULT_PASSKEY_KEY);
  } catch {
    return null;
  }
}

function rememberPasskey(credentialId: string): void {
  try {
    window.localStorage.setItem(DEFAULT_PASSKEY_KEY, credentialId);
  } catch {}
}

export function forgetRememberedPasskey(): void {
  try {
    window.localStorage.removeItem(DEFAULT_PASSKEY_KEY);
  } catch {}
}

interface SignalApi {
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
  signalAllAcceptedCredentials?: (options: {
    rpId: string;
    userId: string;
    allAcceptedCredentialIds: string[];
  }) => Promise<void>;
}
const SIGNAL_TIMEOUT_MS = 3000;

function signalApi(): SignalApi | null {
  const api = (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential;
  return typeof api === 'function' ? (api as SignalApi) : null;
}

async function bestEffort(call: () => Promise<void>): Promise<void> {
  try {
    await Promise.race([call(), new Promise<void>((resolve) => setTimeout(resolve, SIGNAL_TIMEOUT_MS))]);
  } catch {}
}

export async function signalUnknownPasskey(credentialId: string): Promise<void> {
  const api = signalApi();
  if (!api?.signalUnknownCredential) return;
  await bestEffort(() => api.signalUnknownCredential!({ rpId: window.location.hostname, credentialId }));
}

function isSyncState(value: unknown): value is { rpId: string; userId: string; credentialIds: string[] } {
  return (
    isRecord(value) &&
    typeof value.rpId === 'string' &&
    typeof value.userId === 'string' &&
    Array.isArray(value.credentialIds) &&
    value.credentialIds.every((id) => typeof id === 'string')
  );
}

export async function syncAcceptedPasskeys(): Promise<void> {
  const api = signalApi();
  if (!api?.signalAllAcceptedCredentials) return;
  try {
    const response = await apiFetch('/api/auth/passkeys/sync');
    if (!response.ok) return;
    const body: unknown = await response.json();
    if (!isSyncState(body) || body.credentialIds.length === 0) return;
    await bestEffort(() =>
      api.signalAllAcceptedCredentials!({
        rpId: body.rpId,
        userId: body.userId,
        allAcceptedCredentialIds: body.credentialIds,
      }),
    );
  } catch {}
}

export async function loginWithPasskey(input: { credentialId?: string } = {}): Promise<string> {
  const options = (await post('/api/auth/passkey/login/options', 'login', true)) as Record<string, unknown>;
  const optionsJSON = input.credentialId
    ? { ...options, allowCredentials: [{ id: input.credentialId, type: 'public-key' }] }
    : options;
  let response;
  try {
    response = await startAuthentication({
      optionsJSON: optionsJSON as unknown as Parameters<typeof startAuthentication>[0]['optionsJSON'],
    });
  } catch (err) {
    throw sdkFailure(err);
  }
  try {
    await post('/api/auth/passkey/login/verify', 'login', false, { response });
  } catch (err) {
    if (err instanceof ApiError && err.failure.code === 'passkey_unknown_credential') {
      if (rememberedPasskey() === response.id) forgetRememberedPasskey();
      void signalUnknownPasskey(response.id);
    }
    throw err;
  }
  rememberPasskey(response.id);
  void syncAcceptedPasskeys();
  return response.id;
}

export async function registerPasskey(input: { enrollCode?: string; deviceLabel: string }): Promise<void> {
  const body = input.enrollCode ? { enrollCode: input.enrollCode } : {};
  const options = await post('/api/auth/passkey/register/options', 'register', true, body);
  let response;
  try {
    response = await startRegistration({
      optionsJSON: options as Parameters<typeof startRegistration>[0]['optionsJSON'],
    });
  } catch (err) {
    throw sdkFailure(err);
  }
  await post('/api/auth/passkey/register/verify', 'register', false, {
    ...body,
    response,
    deviceLabel: input.deviceLabel,
  });
}

export async function fetchWithRecentAuth(
  path: string,
  init: RequestInit,
  reauth: (operation: PasskeyOperation) => Promise<unknown>,
  operation: PasskeyOperation = path === '/api/auth/passkeys/enroll-link'
    ? 'link'
    : init.method === 'DELETE'
      ? 'remove'
      : 'rename',
): Promise<Response> {
  const res = await passkeyFetch(path, operation, init);
  if (res.status !== 403) return res;
  let code = '';
  try {
    code = ((await res.clone().json()) as { error?: string }).error ?? '';
  } catch {}
  if (code !== 'reauth_required') return res;
  await reauth(operation);
  return passkeyFetch(path, operation, init);
}

export async function fetchWithRecentPasskey(path: string, init: RequestInit): Promise<Response> {
  return fetchWithRecentAuth(path, init, () => loginWithPasskey({ credentialId: rememberedPasskey() ?? undefined }));
}
