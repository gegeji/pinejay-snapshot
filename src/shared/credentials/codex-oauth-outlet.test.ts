import http from 'node:http';
import { once } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CODEX_OAUTH_PATH_PREFIX,
  createCodexOauthOutletHandler,
  type CodexOauthTokenSource,
} from './codex-oauth-outlet.js';
import { CodexLoginUnavailable } from './codex-oauth-tokens.js';
import { createCredentialProxyHandler } from './credential-proxy.js';
import { log } from '../log.js';
import { CODEX_OAUTH_OUTLET } from '../providers/codex-home.js';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const servers: http.Server[] = [];

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

function readBody(stream: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function send(
  base: string,
  pathAndQuery: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${base}${pathAndQuery}`,
      { method: init.method ?? 'GET', headers: init.headers },
      (res) => {
        readBody(res).then((body) => resolve({ status: res.statusCode ?? 0, body }), reject);
      },
    );
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

async function fixture(options: { access?: CodexOauthTokenSource['access']; upstreamStatus?: number } = {}) {
  const seen: Seen[] = [];
  const upstream = await listen(async (req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: await readBody(req) });
    res.writeHead(options.upstreamStatus ?? 200, { 'content-type': 'text/event-stream', 'x-upstream': 'yes' });
    res.end('data: {"type":"response.completed"}\n\n');
  });
  const tokens = {
    access: vi.fn(options.access ?? (async () => ({ accessToken: 'at-real', accountId: 'acct-real' }))),
    reportRejected: vi.fn(),
  };
  const handler = createCodexOauthOutletHandler({
    pathPrefix: '/codex-oauth',
    tokens,
    isAuthorized: (bearer) => bearer === 'container-bearer',
    upstream: `${upstream}/backend-api/codex`,
  });
  const proxy = await listen(
    createCredentialProxyHandler({
      outletRegistry: { outlets: new Map() },
      resolveBearerIdentity: () => null,
      localHandlers: [{ pathPrefix: '/codex-oauth', handler }],
    }),
  );
  return { seen, tokens, proxy };
}

const AUTHORIZED = { authorization: 'Bearer container-bearer' };

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('codex-oauth outlet', () => {
  it('serves the outlet path that containers and Host turns are given', () => {
    expect(CODEX_OAUTH_PATH_PREFIX).toBe(`/${CODEX_OAUTH_OUTLET}`);
  });

  it.each([
    ['POST', '/codex-oauth/responses', '/backend-api/codex/responses'],
    ['POST', '/codex-oauth/responses/compact', '/backend-api/codex/responses/compact'],
    ['GET', '/codex-oauth/models?client_version=0.172.0', '/backend-api/codex/models?client_version=0.172.0'],
  ])('forwards %s %s with the real token in place of the caller credentials', async (method, path, upstreamPath) => {
    const { seen, proxy } = await fixture();
    const response = await send(proxy, path, {
      method,
      headers: {
        ...AUTHORIZED,
        'chatgpt-account-id': 'acct-forged',
        'x-api-key': 'container-bearer',
        'proxy-authorization': 'Basic Zm9vOmJhcg==',
        cookie: 'session=forged',
        originator: 'codex_exec',
        'content-type': 'application/json',
      },
      body: method === 'POST' ? '{"model":"gpt-test"}' : undefined,
    });

    expect(response).toEqual({ status: 200, body: 'data: {"type":"response.completed"}\n\n' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe(method);
    expect(seen[0]!.url).toBe(upstreamPath);
    expect(seen[0]!.body).toBe(method === 'POST' ? '{"model":"gpt-test"}' : '');
    expect(seen[0]!.headers.authorization).toBe('Bearer at-real');
    expect(seen[0]!.headers['chatgpt-account-id']).toBe('acct-real');
    expect(seen[0]!.headers.originator).toBe('codex_exec');
    for (const name of ['x-api-key', 'proxy-authorization', 'cookie']) expect(seen[0]!.headers[name]).toBeUndefined();
    expect(JSON.stringify(seen[0]!.headers)).not.toContain('container-bearer');
  });

  it.each([
    ['POST', '/codex-oauth/ps/mcp'],
    ['POST', '/codex-oauth/backend-api/ps/mcp'],
    ['GET', '/codex-oauth/wham/usage'],
    ['POST', '/codex-oauth/models'],
    ['POST', '/codex-oauth/responses?debug=1'],
    ['POST', '/codex-oauth/responses/'],
    ['POST', '/codex-oauth/responses/compact/extra'],
    ['POST', '/codex-oauth/%72esponses'],
    ['POST', '/codex-oauth'],
  ])('refuses %s %s without asking for a token', async (method, path) => {
    const { seen, tokens, proxy } = await fixture();
    const response = await send(proxy, path, {
      method,
      headers: AUTHORIZED,
      body: method === 'POST' ? '{}' : undefined,
    });
    expect(response.status).toBe(403);
    expect(seen).toHaveLength(0);
    expect(tokens.access).not.toHaveBeenCalled();
  });

  it('answers a WebSocket attempt with 426 so Codex falls back to HTTP, without asking for a token', async () => {
    const { seen, tokens, proxy } = await fixture();
    const response = await send(proxy, '/codex-oauth/responses', { headers: { ...AUTHORIZED, upgrade: 'websocket' } });
    expect(response.status).toBe(426);
    expect(seen).toHaveLength(0);
    expect(tokens.access).not.toHaveBeenCalled();
  });

  it.each([
    ['no credential', {}],
    ['an unknown bearer', { authorization: 'Bearer someone-else' }],
    ['the bearer only as an API key header', { 'x-api-key': 'container-bearer' }],
  ])('refuses a caller with %s', async (_label, headers: Record<string, string>) => {
    const { seen, tokens, proxy } = await fixture();
    const response = await send(proxy, '/codex-oauth/responses', { method: 'POST', headers, body: '{}' });
    expect(response.status).toBe(401);
    expect(seen).toHaveLength(0);
    expect(tokens.access).not.toHaveBeenCalled();
  });

  it('answers 503 when the Host has no usable ChatGPT login', async () => {
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const { seen, proxy } = await fixture({
      access: async () => {
        throw new CodexLoginUnavailable('the Codex OAuth store has no auth.json');
      },
    });
    const response = await send(proxy, '/codex-oauth/responses', { method: 'POST', headers: AUTHORIZED, body: '{}' });
    expect(response.status).toBe(503);
    expect(response.body).toContain('no auth.json');
    expect(seen).toHaveLength(0);
  });

  it('marks the access token rejected when the upstream answers 401', async () => {
    const { tokens, proxy } = await fixture({ upstreamStatus: 401 });
    const response = await send(proxy, '/codex-oauth/responses', { method: 'POST', headers: AUTHORIZED, body: '{}' });
    expect(response.status).toBe(401);
    expect(tokens.reportRejected).toHaveBeenCalledWith('at-real');
  });
});
