import { knownErrorBody } from './http-errors.js';
import { readPublicAccessRaw, setRunningPublicAccess } from '../../shared/runtime-board/public-access-settings.js';
import type { IncomingMessage, ServerResponse } from 'http';
import net from 'net';

import type { DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { PublicPasskeyRoutes } from './passkey-routes.js';
import type { PublicRejectionLog } from './public-rejections.js';

export interface PublicListenerConfig {
  origin: URL;
  port: number;
}

export function resolvePublicListenerConfig(
  rawOrigin: string,
  rawPort: string,
  localPort: number,
): PublicListenerConfig | null {
  const origin = rawOrigin.trim();
  const port = rawPort.trim();
  if (!origin && !port) return null;
  if (!origin || !port) {
    throw new Error(
      'NANOCLAW_DASHBOARD_PUBLIC_ORIGIN and NANOCLAW_DASHBOARD_PUBLIC_PORT must be set together to enable the public listener',
    );
  }

  let url: URL;
  try {
    url = new URL(origin);
  } catch (err) {
    throw new Error(`NANOCLAW_DASHBOARD_PUBLIC_ORIGIN is not a valid URL: ${origin}`, { cause: err });
  }
  if (url.protocol !== 'https:' || url.origin !== origin.replace(/\/$/, '')) {
    throw new Error(`NANOCLAW_DASHBOARD_PUBLIC_ORIGIN must be a bare https origin such as https://nano.example.com`);
  }

  const parsedPort = Number(port);
  if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
    throw new Error(`NANOCLAW_DASHBOARD_PUBLIC_PORT must be a TCP port: ${port}`);
  }
  if (parsedPort === localPort) {
    throw new Error('NANOCLAW_DASHBOARD_PUBLIC_PORT must differ from NANOCLAW_RUNTIME_BOARD_PORT');
  }
  return { origin: url, port: parsedPort };
}

export function resolveConfiguredPublicListener(localPort: number): PublicListenerConfig | null {
  const raw = readPublicAccessRaw();
  return resolvePublicListenerConfig(raw.origin, raw.port, localPort);
}

export function resolveStartupPublicListener(localPort: number): PublicListenerConfig | null {
  const config = resolveConfiguredPublicListener(localPort);
  setRunningPublicAccess(config ? { origin: config.origin.origin, port: config.port } : null);
  return config;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function publicClientIp(req: IncomingMessage): string | null {
  const raw = req.headers['cf-connecting-ip'];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return net.isIP(value) ? value : null;
}

export function rejectByPublicGate(
  req: IncomingMessage,
  res: ServerResponse,
  origin: URL,
  rejections?: PublicRejectionLog,
): boolean {
  if ((req.headers.host ?? '') !== origin.host) {
    rejections?.record('host', publicClientIp(req), requestPath(req));
    sendJson(res, 403, knownErrorBody('host_not_allowed', 'auth_host_not_allowed'));
    return true;
  }
  if (!SAFE_METHODS.has(req.method ?? 'GET') && req.headers.origin !== origin.origin) {
    rejections?.record('origin', publicClientIp(req), requestPath(req));
    sendJson(res, 403, knownErrorBody('origin_not_allowed', 'auth_origin_not_allowed'));
    return true;
  }
  return false;
}

function requestPath(req: IncomingMessage): string {
  const url = req.url ?? '/';
  const query = url.indexOf('?');
  return query === -1 ? url : url.slice(0, query);
}

export function loginRedirectLocation(pathname: string, search: string): string {
  const next = `${pathname}${search}`;
  if (!next.startsWith('/') || next.startsWith('//') || next.startsWith('/runtime/login')) return '/runtime/login';
  return `/runtime/login?next=${encodeURIComponent(next)}`;
}

export function applyPublicAccessGate(
  req: IncomingMessage,
  res: ServerResponse,
  requestUrl: URL,
  deps: {
    gateway: DashboardAuthGateway;
    passkeyRoutes: PublicPasskeyRoutes;
    rejections?: PublicRejectionLog;
    extensionDenied?: (method: string, pathname: string) => boolean;
    extensionPublic?: (method: string, pathname: string) => boolean;
  },
): 'handled' | 'continue' {
  const method = req.method ?? 'GET';
  const { pathname, search } = requestUrl;

  if (pathname === '/runtime' || pathname.startsWith('/runtime/')) return 'continue';

  if (deps.extensionDenied?.(method, pathname)) {
    sendJson(res, 404, knownErrorBody('not_found', 'request_not_found'));
    return 'handled';
  }

  if (deps.extensionPublic?.(method, pathname)) return 'continue';

  if (deps.passkeyRoutes.handle(req, res, pathname)) return 'handled';

  let outcome;
  try {
    outcome = deps.gateway.authenticate({ cookie: req.headers.cookie, clientIp: publicClientIp(req) });
  } catch {
    sendJson(res, 500, knownErrorBody('session_check_failed', 'auth_session_check_failed'));
    return 'handled';
  }
  if (outcome.status === 'allow') {
    if (outcome.setCookies) res.setHeader('Set-Cookie', outcome.setCookies);
    return 'continue';
  }
  deps.rejections?.record(outcome.status, publicClientIp(req), pathname);

  if (method === 'GET' && !pathname.startsWith('/api/') && (req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(302, { location: loginRedirectLocation(pathname, search), 'cache-control': 'no-cache' });
    res.end();
    return 'handled';
  }

  if (outcome.status === 'not-configured')
    sendJson(res, 503, knownErrorBody('dashboard_passkey_not_configured', 'passkey_not_configured'));
  else sendJson(res, 401, knownErrorBody('unauthenticated', 'auth_unauthenticated'));
  return 'handled';
}
