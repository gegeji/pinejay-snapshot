import { knownErrorBody } from './http-errors.js';
import type { IncomingMessage, ServerResponse } from 'http';

import type { DashboardAuthGateway, SessionProvider } from '../../shared/dashboard-auth/gateway.js';
import { FallbackAuthError, type FallbackAuthenticator } from '../../shared/dashboard-auth/fallbacks.js';
import {
  OPERATOR_USERNAME,
  PasskeyVerificationError,
  type PasskeyAuthenticator,
  type PasskeyRequestContext,
  type RegistrationAuthorization,
} from '../../shared/dashboard-auth/passkey.js';
import { publicClientIp } from './public-access.js';

type ReadJsonBody = (req: IncomingMessage) => Promise<unknown>;

function sendJson(res: ServerResponse, status: number, body: unknown, setCookies?: string[]): void {
  const headers: Record<string, string | string[]> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  if (setCookies?.length) headers['set-cookie'] = setCookies;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

function stringField(body: unknown, key: string): string | undefined {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' ? value : undefined;
}

const CEREMONY_LIMIT_PER_MINUTE = 30;

export interface PublicPasskeyRoutes {
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean;
}

function fallbackErrorResponse(
  err: FallbackAuthError,
  method: 'totp' | 'recovery',
): { status: number; body: ReturnType<typeof knownErrorBody> } {
  switch (err.reason) {
    case 'invalid_code':
      return {
        status: 401,
        body: knownErrorBody('invalid_code', method === 'totp' ? 'auth_totp_invalid' : 'auth_recovery_code_invalid'),
      };
    case 'rate_limited':
      return { status: 429, body: knownErrorBody('too_many_failures', 'auth_code_rate_limited') };
    case 'not_configured':
      return { status: 409, body: knownErrorBody('method_not_configured', 'auth_method_not_configured') };
    case 'unavailable':
      return { status: 409, body: knownErrorBody('totp_unavailable', 'auth_totp_unavailable') };
    case 'setup_expired':
      return { status: 409, body: knownErrorBody('totp_setup_expired', 'auth_totp_setup_expired') };
  }
}

export function createPublicPasskeyRoutes(deps: {
  gateway: DashboardAuthGateway;
  passkeys: PasskeyAuthenticator;
  fallbacks?: FallbackAuthenticator | null;
  readJsonBody: ReadJsonBody;
  now?: () => number;
}): PublicPasskeyRoutes {
  const now = deps.now ?? (() => Date.now());
  let windowStart = 0;
  let windowCount = 0;
  const allowCeremony = (): boolean => {
    const current = now();
    if (current - windowStart >= 60_000) {
      windowStart = current;
      windowCount = 0;
    }
    windowCount += 1;
    return windowCount <= CEREMONY_LIMIT_PER_MINUTE;
  };

  const registrationAuthorization = (
    req: IncomingMessage,
    body: unknown,
  ): RegistrationAuthorization | 'unauthenticated' | 'reauth_required' => {
    const code = stringField(body, 'enrollCode');
    if (code) return { kind: 'enroll-code', code };
    const session = deps.gateway.sessionInfo({ cookie: req.headers.cookie });
    if (!session.authenticated || !session.username) return 'unauthenticated';
    if (!deps.gateway.hasRecentAuth({ cookie: req.headers.cookie })) return 'reauth_required';
    return { kind: 'session', username: session.username };
  };

  const run = (res: ServerResponse, flow: string, work: () => Promise<void>): void => {
    void work().catch((err: unknown) => {
      if (err instanceof FallbackAuthError) {
        const { status, body } = fallbackErrorResponse(err, flow === 'totp' ? 'totp' : 'recovery');
        sendJson(res, status, body);
        return;
      }
      if (err instanceof PasskeyVerificationError && err.reason === 'unknown_credential') {
        sendJson(res, 401, knownErrorBody('unknown_credential', 'passkey_unknown_credential'));
        return;
      }
      if (err instanceof PasskeyVerificationError) {
        const status = err.reason === 'invalid_enroll_code' ? 403 : 401;
        sendJson(
          res,
          status,
          knownErrorBody(
            err.reason === 'invalid_enroll_code' ? err.reason : 'invalid_passkey',
            err.reason === 'invalid_enroll_code' ? 'passkey_invalid_enroll_code' : 'passkey_verification_failed',
          ),
        );
        return;
      }
      sendJson(
        res,
        500,
        flow === 'totp' || flow === 'recovery'
          ? knownErrorBody('auth_request_failed', 'auth_code_login_failed')
          : knownErrorBody(
              'passkey_request_failed',
              flow === 'login' ? 'passkey_login_failed' : 'passkey_registration_failed',
            ),
      );
    });
  };

  return {
    handle(req, res, pathname) {
      const method = req.method ?? 'GET';

      if (pathname === '/api/auth/session') {
        if (method !== 'GET') sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
        else {
          try {
            sendJson(res, 200, deps.gateway.sessionInfo({ cookie: req.headers.cookie }));
          } catch {
            sendJson(res, 500, knownErrorBody('session_check_failed', 'auth_session_check_failed'));
          }
        }
        return true;
      }

      if (pathname === '/api/auth/logout') {
        if (method !== 'POST') {
          sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
          return true;
        }
        try {
          const { setCookies } = deps.gateway.logout({ cookie: req.headers.cookie, clientIp: publicClientIp(req) });
          sendJson(res, 200, { ok: true }, setCookies);
        } catch {
          sendJson(res, 500, knownErrorBody('logout_failed', 'auth_logout_failed'));
        }
        return true;
      }

      const codeLogin = /^\/api\/auth\/(totp|recovery)\/login$/.exec(pathname);
      if (codeLogin) {
        if (method !== 'POST') {
          sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
          return true;
        }
        if (!allowCeremony()) {
          sendJson(res, 429, knownErrorBody('too_many_requests', 'passkey_rate_limited'));
          return true;
        }
        const flow = codeLogin[1] as 'totp' | 'recovery';
        const clientIp = publicClientIp(req);
        run(res, flow, async () => {
          const fallbacks = deps.fallbacks;
          if (!fallbacks) {
            sendJson(res, 409, knownErrorBody('method_not_configured', 'auth_method_not_configured'));
            return;
          }
          let body: unknown = {};
          try {
            body = await deps.readJsonBody(req);
          } catch {}
          const code = stringField(body, 'code') ?? '';
          const username =
            flow === 'totp'
              ? fallbacks.loginWithTotp(code, { clientIp })
              : fallbacks.loginWithRecoveryCode(code, { clientIp });
          const provider: SessionProvider = flow;
          const { setCookies, expiresAt } = deps.gateway.startSession(username, clientIp, provider);
          sendJson(res, 200, { ok: true, expiresAt }, setCookies);
        });
        return true;
      }

      const ceremony = /^\/api\/auth\/passkey\/(login|register)\/(options|verify)$/.exec(pathname);
      if (!ceremony) return false;
      if (method !== 'POST') {
        sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
        return true;
      }
      if (!allowCeremony()) {
        sendJson(res, 429, knownErrorBody('too_many_requests', 'passkey_rate_limited'));
        return true;
      }
      const [, flow, step] = ceremony;
      const clientIp = publicClientIp(req);
      const context: PasskeyRequestContext = { clientIp };

      run(res, flow, async () => {
        let body: unknown = {};
        try {
          body = await deps.readJsonBody(req);
        } catch {}

        if (flow === 'login') {
          if (!deps.passkeys.hasPasskeys()) {
            sendJson(res, 503, knownErrorBody('dashboard_passkey_not_configured', 'passkey_not_configured'));
            return;
          }
          if (step === 'options') {
            sendJson(res, 200, await deps.passkeys.loginOptions());
            return;
          }
          const username = await deps.passkeys.verifyLogin(
            body && typeof body === 'object' ? (body as Record<string, unknown>).response : undefined,
            context,
          );
          const { setCookies, expiresAt } = deps.gateway.startSession(username, clientIp, 'passkey');
          sendJson(res, 200, { ok: true, expiresAt }, setCookies);
          return;
        }

        const authorization = registrationAuthorization(req, body);
        if (authorization === 'unauthenticated') {
          sendJson(res, 401, knownErrorBody('unauthenticated', 'auth_unauthenticated'));
          return;
        }
        if (authorization === 'reauth_required') {
          sendJson(res, 403, knownErrorBody('reauth_required', 'auth_reauth_required'));
          return;
        }
        if (step === 'options') {
          sendJson(res, 200, await deps.passkeys.registrationOptions(authorization, context));
          return;
        }
        const passkey = await deps.passkeys.verifyRegistration(
          authorization,
          body && typeof body === 'object' ? (body as Record<string, unknown>).response : undefined,
          stringField(body, 'deviceLabel') ?? '',
          context,
        );
        if (authorization.kind === 'enroll-code') {
          const { setCookies, expiresAt } = deps.gateway.startSession(OPERATOR_USERNAME, clientIp, 'passkey');
          sendJson(res, 200, { ok: true, passkey, expiresAt }, setCookies);
        } else {
          sendJson(res, 200, { ok: true, passkey });
        }
      });
      return true;
    },
  };
}

interface PasskeyManagementDeps {
  passkeys: PasskeyAuthenticator | null;
  actorId: () => string;
  readJsonBody: ReadJsonBody;
  context: () => PasskeyRequestContext;
  hasRecentAuth: () => boolean;
  publicEntry: boolean;
}

export function handlePasskeyManagementRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: PasskeyManagementDeps,
): boolean {
  if (pathname !== '/api/auth/passkeys' && !pathname.startsWith('/api/auth/passkeys/')) return false;
  try {
    dispatchPasskeyManagement(req, res, pathname, deps);
  } catch {
    if (!res.headersSent)
      sendJson(
        res,
        500,
        knownErrorBody(
          'passkey_request_failed',
          pathname === '/api/auth/passkeys'
            ? 'passkey_list_failed'
            : pathname === '/api/auth/passkeys/enroll-link'
              ? 'passkey_enroll_link_failed'
              : req.method === 'DELETE'
                ? 'passkey_remove_failed'
                : 'passkey_rename_failed',
        ),
      );
  }
  return true;
}

function dispatchPasskeyManagement(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: PasskeyManagementDeps,
): void {
  const method = req.method ?? 'GET';
  const { passkeys } = deps;
  if (!passkeys) {
    sendJson(res, 409, knownErrorBody('public_listener_not_configured', 'passkey_management_unavailable'));
    return;
  }

  if (pathname === '/api/auth/passkeys') {
    if (method !== 'GET') sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
    else sendJson(res, 200, { passkeys: passkeys.list() });
    return;
  }

  if (pathname === '/api/auth/passkeys/enroll-link') {
    if (method !== 'POST') sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
    else if (!deps.hasRecentAuth()) sendJson(res, 403, knownErrorBody('reauth_required', 'auth_reauth_required'));
    else sendJson(res, 200, passkeys.issueEnrollmentLink(deps.actorId(), deps.context()));
    return;
  }

  if (pathname === '/api/auth/passkeys/sync') {
    if (method !== 'GET') sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
    else if (!deps.publicEntry) sendJson(res, 404, knownErrorBody('not_found', 'request_not_found'));
    else sendJson(res, 200, passkeys.syncState());
    return;
  }

  const match = /^\/api\/auth\/passkeys\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (!match) {
    sendJson(res, 404, knownErrorBody('not_found', 'request_not_found'));
    return;
  }
  const credentialId = match[1];

  if (method === 'DELETE') {
    if (!deps.hasRecentAuth()) sendJson(res, 403, knownErrorBody('reauth_required', 'auth_reauth_required'));
    else if (passkeys.remove(credentialId, deps.actorId(), deps.context())) sendJson(res, 200, { ok: true });
    else sendJson(res, 404, knownErrorBody('not_found', 'passkey_not_found'));
    return;
  }

  if (method === 'PATCH') {
    void deps.readJsonBody(req).then(
      (body) => {
        const deviceLabel = stringField(body, 'deviceLabel');
        if (deviceLabel === undefined) {
          sendJson(res, 400, knownErrorBody('invalid_body', 'passkey_invalid_request'));
          return;
        }
        try {
          const renamed = passkeys.rename(credentialId, deviceLabel, deps.actorId(), deps.context());
          if (renamed) sendJson(res, 200, { ok: true });
          else sendJson(res, 404, knownErrorBody('not_found', 'passkey_not_found'));
        } catch {
          sendJson(res, 500, knownErrorBody('passkey_request_failed', 'passkey_rename_failed'));
        }
      },
      () => sendJson(res, 400, knownErrorBody('invalid_body', 'passkey_invalid_request')),
    );
    return;
  }

  sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
}

interface FallbackManagementDeps {
  fallbacks: FallbackAuthenticator | null;
  actorId: () => string;
  readJsonBody: ReadJsonBody;
  context: () => PasskeyRequestContext;
  hasRecentAuth: () => boolean;
}

const FALLBACK_PATHS = new Set([
  '/api/auth/fallbacks',
  '/api/auth/totp/setup',
  '/api/auth/totp/confirm',
  '/api/auth/recovery/regenerate',
]);

export function handleFallbackManagementRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: FallbackManagementDeps,
): boolean {
  if (!FALLBACK_PATHS.has(pathname)) return false;
  const method = req.method ?? 'GET';
  const { fallbacks } = deps;
  const failed = (): void => {
    if (!res.headersSent)
      sendJson(
        res,
        500,
        knownErrorBody(
          'auth_request_failed',
          pathname === '/api/auth/fallbacks'
            ? 'auth_fallback_status_failed'
            : pathname === '/api/auth/recovery/regenerate'
              ? 'auth_recovery_regenerate_failed'
              : 'auth_totp_setup_failed',
        ),
      );
  };
  if (!fallbacks) {
    sendJson(res, 409, knownErrorBody('public_listener_not_configured', 'passkey_management_unavailable'));
    return true;
  }

  if (pathname === '/api/auth/fallbacks') {
    if (method !== 'GET') sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
    else {
      try {
        sendJson(res, 200, fallbacks.status());
      } catch {
        failed();
      }
    }
    return true;
  }

  if (method !== 'POST') {
    sendJson(res, 405, knownErrorBody('method_not_allowed', 'request_method_not_allowed'));
    return true;
  }
  if (!deps.hasRecentAuth()) {
    sendJson(res, 403, knownErrorBody('reauth_required', 'auth_reauth_required'));
    return true;
  }

  void (async () => {
    let body: unknown = {};
    try {
      body = await deps.readJsonBody(req);
    } catch {}
    try {
      if (pathname === '/api/auth/totp/setup') {
        sendJson(res, 200, fallbacks.beginTotpSetup(deps.actorId(), deps.context()));
      } else if (pathname === '/api/auth/totp/confirm') {
        const setupId = stringField(body, 'setupId');
        const code = stringField(body, 'code');
        if (!setupId || code === undefined) {
          sendJson(res, 400, knownErrorBody('invalid_body', 'passkey_invalid_request'));
          return;
        }
        const result = fallbacks.confirmTotpSetup(setupId, code, deps.actorId(), deps.context());
        sendJson(res, 200, { ok: true, recoveryCodes: result.recoveryCodes });
      } else {
        sendJson(res, 200, { ok: true, ...fallbacks.regenerateRecoveryCodes(deps.actorId(), deps.context()) });
      }
    } catch (err) {
      if (err instanceof FallbackAuthError) {
        const { status, body: errorBody } = fallbackErrorResponse(err, 'totp');
        sendJson(res, err.reason === 'invalid_code' ? 400 : status, errorBody);
        return;
      }
      failed();
    }
  })();
  return true;
}
