import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import { aiEgressAgentFor } from './ai-egress.js';
import { CodexLoginUnavailable, CodexOauthTokens, type CodexOauthAccess } from './codex-oauth-tokens.js';
import { filterResponseHeaders, type CredentialProxyLocalHandler } from './credential-proxy.js';
import { log } from '../log.js';

export const CODEX_OAUTH_UPSTREAM = 'https://chatgpt.com/backend-api/codex';
export const CODEX_OAUTH_PATH_PREFIX = '/codex-oauth';

const ALLOWED_ROUTES: ReadonlyArray<{ method: string; path: string; allowsQuery: boolean }> = [
  { method: 'POST', path: '/responses', allowsQuery: false },
  { method: 'POST', path: '/responses/compact', allowsQuery: false },
  { method: 'GET', path: '/models', allowsQuery: true },
];

const CALLER_CREDENTIAL_HEADERS = [
  'authorization',
  'chatgpt-account-id',
  'x-api-key',
  'x-goog-api-key',
  'proxy-authorization',
  'cookie',
];

export interface CodexOauthTokenSource {
  access(): Promise<CodexOauthAccess>;
  reportRejected(accessToken: string): void;
}

export interface CodexOauthOutletOptions {
  pathPrefix: string;
  tokens: CodexOauthTokenSource;
  isAuthorized: (bearer: string) => boolean;
  upstream?: string;
  aiEgressProxy?: string;
  onActivity?: (bearer: string) => void;
}

function callerBearer(headers: http.IncomingHttpHeaders): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? '');
  return match ? match[1] : null;
}

function sendText(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: string): void {
  req.resume();
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(body);
}

function allowedRoute(method: string | undefined, url: URL, pathPrefix: string): string | null {
  const suffix = url.pathname.slice(pathPrefix.length);
  const route = ALLOWED_ROUTES.find((entry) => entry.method === method && entry.path === suffix);
  if (!route || (url.search && !route.allowsQuery)) return null;
  return route.path;
}

export function createCodexOauthOutletHandler(options: CodexOauthOutletOptions): http.RequestListener {
  const upstream = new URL(options.upstream ?? CODEX_OAUTH_UPSTREAM);
  const pathPrefix = options.pathPrefix.replace(/\/+$/, '');

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bearer = callerBearer(req.headers);
    if (!bearer || !options.isAuthorized(bearer)) {
      sendText(req, res, 401, 'Unauthorized');
      return;
    }
    const incoming = new URL(req.url ?? '/', 'http://credential-proxy.local');
    const route = allowedRoute(req.method, incoming, pathPrefix);
    if (!route && req.method === 'GET' && incoming.pathname === `${pathPrefix}/responses`) {
      sendText(req, res, 426, 'The ChatGPT Responses WebSocket is not available through the credential proxy');
      return;
    }
    if (!route) {
      sendText(req, res, 403, 'This ChatGPT endpoint is not available through the credential proxy');
      return;
    }

    let access: CodexOauthAccess;
    try {
      access = await options.tokens.access();
    } catch (err) {
      if (!(err instanceof CodexLoginUnavailable)) throw err;
      log.warn('codex-oauth outlet has no usable ChatGPT login', { reason: err.message });
      sendText(req, res, 503, `The Host has no usable ChatGPT login: ${err.message}`);
      return;
    }

    const target = new URL(upstream.href);
    target.pathname = `${upstream.pathname.replace(/\/+$/, '')}${route}`;
    target.search = incoming.search;
    const headers = filterResponseHeaders(req.headers);
    for (const name of Object.keys(headers)) {
      if (CALLER_CREDENTIAL_HEADERS.includes(name.toLowerCase())) delete headers[name];
    }
    headers.host = target.host;
    headers.authorization = `Bearer ${access.accessToken}`;
    if (access.accountId) headers['chatgpt-account-id'] = access.accountId;

    await new Promise<void>((resolve) => {
      const client = target.protocol === 'https:' ? https : http;
      const upstreamReq = client.request(
        target,
        { method: req.method, headers, agent: aiEgressAgentFor(target, options.aiEgressProxy) },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          if (status === 401) options.tokens.reportRejected(access.accessToken);
          res.writeHead(status, filterResponseHeaders(upstreamRes.headers));
          upstreamRes.on('end', resolve);
          upstreamRes.on('error', (err) => {
            log.warn('codex-oauth outlet upstream stream error', { path: route, err: err.message });
            res.destroy(err);
            resolve();
          });
          const { onActivity } = options;
          if (onActivity) upstreamRes.on('data', () => onActivity(bearer));
          upstreamRes.pipe(res);
        },
      );
      upstreamReq.on('error', (err) => {
        if (!res.headersSent) sendText(req, res, 502, `Upstream connection failed: ${err.message}`);
        else res.destroy(err);
        resolve();
      });
      req.on('error', (err) => {
        upstreamReq.destroy(err);
        resolve();
      });
      req.pipe(upstreamReq);
    });
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      log.error('codex-oauth outlet request failed', { err: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) sendText(req, res, 502, 'codex-oauth outlet failed');
      else res.destroy(err instanceof Error ? err : new Error(String(err)));
    });
  };
}

export function codexOauthLocalHandler(options: {
  stateRoot: string;
  isAuthorized: (bearer: string) => boolean;
  aiEgressProxy?: string;
  onActivity?: (bearer: string) => void;
}): CredentialProxyLocalHandler {
  return {
    pathPrefix: CODEX_OAUTH_PATH_PREFIX,
    handler: createCodexOauthOutletHandler({
      pathPrefix: CODEX_OAUTH_PATH_PREFIX,
      tokens: new CodexOauthTokens({
        authFile: path.join(options.stateRoot, 'codex-auth', 'auth.json'),
        egressProxy: () => options.aiEgressProxy,
      }),
      isAuthorized: options.isAuthorized,
      aiEgressProxy: options.aiEgressProxy,
      onActivity: options.onActivity,
    }),
  };
}
