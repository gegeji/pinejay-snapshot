import http from 'http';
import { once } from 'events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCredentialProxyHandler, type CredentialProviderMap } from './credential-proxy.js';
import type { ApiOutlet, OutletRegistry } from '../db/api-routing.js';
import { log } from '../log.js';

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const envBackup = { ...process.env };

afterEach(() => {
  process.env = { ...envBackup };
  vi.restoreAllMocks();
});

async function startServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind to a TCP port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function request(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: init.method ?? 'GET', headers: init.headers }, async (res) => {
      try {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: await readBody(res) });
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

describe('credential proxy', () => {
  it('preserves quarantine on unchanged reloads and recovers when the key is replaced', async () => {
    const keys: string[] = [];
    const upstream = await startServer((req, res) => {
      const key = String(req.headers['x-api-key']);
      keys.push(key);
      res.writeHead(key === 'expired' ? 401 : 200);
      res.end(key === 'expired' ? '{"error":"invalid_grant"}' : 'ok');
    });
    const registry = (): OutletRegistry => ({
      outlets: new Map([
        [
          'custom',
          {
            id: 'custom',
            upstream: upstream.url,
            authEnvVar: 'KEY',
            protocolFamily: 'anthropic',
            rpmLimit: null,
            fallbackOutletId: null,
          },
        ],
      ]),
    });
    let configuration = { registry: registry(), env: { KEY: 'expired' } };
    const proxy = await startServer(createCredentialProxyHandler({ getConfiguration: () => configuration }));
    try {
      expect((await request(`${proxy.url}/custom/v1/messages`)).status).toBe(401);
      configuration = { registry: registry(), env: { KEY: 'expired' } };
      expect((await request(`${proxy.url}/custom/v1/messages`)).status).toBe(429);
      configuration = { registry: registry(), env: { KEY: 'replacement' } };
      expect((await request(`${proxy.url}/custom/v1/messages`)).status).toBe(200);
      expect(keys).toEqual(['expired', 'replacement']);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('applies a newly published address and credential to the next request', async () => {
    const requests: string[] = [];
    const first = await startServer((req, res) => {
      requests.push(`first:${req.headers['x-api-key']}`);
      res.end('first');
    });
    const second = await startServer((req, res) => {
      requests.push(`second:${req.headers['x-api-key']}`);
      res.end('second');
    });
    const registry = (upstream: string): OutletRegistry => ({
      outlets: new Map([
        [
          'custom',
          {
            id: 'custom',
            upstream,
            authEnvVar: 'CUSTOM_KEY',
            protocolFamily: 'anthropic',
            rpmLimit: null,
            fallbackOutletId: null,
          },
        ],
      ]),
    });
    let configuration = { registry: registry(first.url), env: { CUSTOM_KEY: 'first-secret' } };
    const proxy = await startServer(createCredentialProxyHandler({ getConfiguration: () => configuration }));
    try {
      expect(
        (await request(`${proxy.url}/custom/v1/messages`, { headers: { 'x-api-key': 'container-bearer' } })).body,
      ).toBe('first');
      configuration = { registry: registry(second.url), env: { CUSTOM_KEY: 'second-secret' } };
      expect(
        (await request(`${proxy.url}/custom/v1/messages`, { headers: { 'x-api-key': 'container-bearer' } })).body,
      ).toBe('second');
      expect(requests).toEqual(['first:first-secret', 'second:second-secret']);
    } finally {
      await proxy.close();
      await first.close();
      await second.close();
    }
  });

  it('skips unconfigured pool members when another credential is available', async () => {
    const upstream = await startServer((req, res) => res.end(String(req.headers['x-api-key'])));
    const registry: OutletRegistry = {
      outlets: new Map([
        [
          'custom',
          {
            id: 'custom',
            upstream: upstream.url,
            authEnvVar: 'MISSING_KEY',
            protocolFamily: 'anthropic',
            poolCredentialEnvVars: ['PRESENT_KEY'],
            rpmLimit: null,
            fallbackOutletId: null,
          },
        ],
      ]),
    };
    const proxy = await startServer(
      createCredentialProxyHandler({ outletRegistry: registry, env: { PRESENT_KEY: 'available-secret' } }),
    );
    try {
      for (let i = 0; i < 3; i++)
        expect((await request(`${proxy.url}/custom/v1/messages`)).body).toBe('available-secret');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
  it('routes configured local path prefixes before provider dispatch', async () => {
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {},
        localHandlers: [
          {
            pathPrefix: '/feed/',
            handler: (_req, res) => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end('{"local":true}');
            },
          },
        ],
      }),
    );

    try {
      const res = await request(`${proxy.url}/feed/pending?limit=1`);
      expect(res.status).toBe(200);
      expect(res.body).toBe('{"local":true}');
    } finally {
      await proxy.close();
    }
  });

  it('returns a controlled error when local routing sees a malformed request URL', () => {
    const handler = createCredentialProxyHandler({
      providers: {},
      localHandlers: [
        {
          pathPrefix: '/feed/',
          handler: (_req, res) => {
            res.writeHead(200);
            res.end('local');
          },
        },
      ],
    });
    const response = {
      headersSent: false,
      writeHead: vi.fn(function (this: { headersSent: boolean }) {
        this.headersSent = true;
        return this;
      }),
      end: vi.fn(),
      destroy: vi.fn(),
    };

    expect(() =>
      handler({ url: 'http://[', method: 'GET' } as http.IncomingMessage, response as unknown as http.ServerResponse),
    ).not.toThrow();
    expect(response.writeHead).toHaveBeenCalledWith(400, { 'content-type': 'text/plain' });
    expect(response.end).toHaveBeenCalledWith('Malformed request URL');
  });

  it('replaces x-api-key and forwards body to the selected upstream path', async () => {
    process.env.TEST_API_KEY = 'real-key';
    let captured: CapturedRequest | undefined;
    const upstream = await startServer(async (req, res) => {
      captured = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: await readBody(req),
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: `${upstream.url}/api/anthropic`,
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
      }),
    );

    try {
      const res = await request(`${proxy.url}/test/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': 'placeholder', 'content-type': 'application/json' },
        body: '{"message":"hi"}',
      });

      expect(res.status).toBe(200);
      expect(res.body).toBe('{"ok":true}');
      expect(captured).toMatchObject({
        method: 'POST',
        url: '/api/anthropic/v1/messages',
        body: '{"message":"hi"}',
      });
      expect(captured?.headers['x-api-key']).toBe('real-key');
      expect(captured?.headers.host).toMatch(/^127\.0\.0\.1:/);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('sets bearer authorization for bearer providers', async () => {
    process.env.BEARER_KEY = 'bearer-key';
    let authorization: string | undefined;
    const upstream = await startServer((req, res) => {
      authorization = req.headers.authorization;
      res.writeHead(204);
      res.end();
    });
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          bearer: {
            upstream: upstream.url,
            auth: { type: 'bearer', envVar: 'BEARER_KEY' },
          },
        },
      }),
    );

    try {
      const res = await request(`${proxy.url}/bearer/v1/messages`, {
        headers: { authorization: 'Bearer placeholder' },
      });

      expect(res.status).toBe(204);
      expect(authorization).toBe('Bearer bearer-key');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('returns 404 for unknown provider keys', async () => {
    const proxy = await startServer(createCredentialProxyHandler({ providers: {} }));
    try {
      const res = await request(`${proxy.url}/missing/v1/messages`);
      expect(res.status).toBe(404);
      expect(res.body).toContain("Unknown provider 'missing'");
    } finally {
      await proxy.close();
    }
  });

  it('returns 500 when the selected provider credential is missing', async () => {
    const providers: CredentialProviderMap = {
      test: {
        upstream: 'http://127.0.0.1:1',
        auth: { type: 'header', headerName: 'x-api-key', envVar: 'MISSING_KEY' },
      },
    };
    const proxy = await startServer(createCredentialProxyHandler({ providers }));
    try {
      const res = await request(`${proxy.url}/test/v1/messages`);
      expect(res.status).toBe(500);
      expect(res.body).toContain("Credential not configured for provider 'test'");
    } finally {
      await proxy.close();
    }
  });

  it('passes upstream 4xx and 5xx status and body through', async () => {
    process.env.TEST_API_KEY = 'real-key';
    const upstream = await startServer((_req, res) => {
      res.writeHead(429, { 'content-type': 'text/plain' });
      res.end('rate limited');
    });
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: upstream.url,
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
      }),
    );

    try {
      const res = await request(`${proxy.url}/test/v1/messages`);
      expect(res.status).toBe(429);
      expect(res.headers['content-type']).toBe('text/plain');
      expect(res.body).toBe('rate limited');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('returns 502 when upstream connection fails', async () => {
    process.env.TEST_API_KEY = 'real-key';
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: 'http://127.0.0.1:1',
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
      }),
    );

    try {
      const res = await request(`${proxy.url}/test/v1/messages`);
      expect(res.status).toBe(502);
      expect(res.body).toContain('Upstream connection failed');
    } finally {
      await proxy.close();
    }
  });

  it('sends AI upstreams through the egress proxy and fails when it is down', async () => {
    process.env.TEST_API_KEY = 'real-key';
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: 'https://api.anthropic.com',
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
        aiEgressProxy: 'http://127.0.0.1:1',
      }),
    );

    try {
      const res = await request(`${proxy.url}/test/v1/messages`);
      expect(res.status).toBe(502);
      expect(res.body).toContain('127.0.0.1:1');
    } finally {
      await proxy.close();
    }
  });

  it('skips bearer auth when resolveBearerIdentity is not provided', async () => {
    process.env.TEST_API_KEY = 'real-key';
    const upstream = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: upstream.url,
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
      }),
    );
    try {
      const res = await request(`${proxy.url}/test/v1/messages`);
      expect(res.status).toBe(200);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('rejects requests with no bearer when resolveBearerIdentity is wired', async () => {
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: 'http://127.0.0.1:1',
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
        resolveBearerIdentity: () => null,
      }),
    );
    try {
      const res = await request(`${proxy.url}/test/v1/messages`);
      expect(res.status).toBe(401);
      expect(res.body).not.toContain('test');
      expect(res.body).not.toContain('outlet');
    } finally {
      await proxy.close();
    }
  });

  it('rejects requests when bearer does not resolve to an identity', async () => {
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: 'http://127.0.0.1:1',
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
        resolveBearerIdentity: (b) => (b === 'known' ? { agentGroupId: 'g', sessionId: 's' } : null),
      }),
    );
    try {
      const res = await request(`${proxy.url}/test/v1/messages`, {
        headers: { 'x-api-key': 'unknown-bearer' },
      });
      expect(res.status).toBe(401);
    } finally {
      await proxy.close();
    }
  });

  it('accepts a valid bearer from x-api-key and forwards with the real key', async () => {
    process.env.TEST_API_KEY = 'real-key';
    const onBearerActivity = vi.fn();
    let upstreamXApiKey: string | undefined;
    const upstream = await startServer((req, res) => {
      upstreamXApiKey = req.headers['x-api-key'] as string;
      res.writeHead(200);
      res.end('ok');
    });
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: upstream.url,
            auth: { type: 'header', headerName: 'x-api-key', envVar: 'TEST_API_KEY' },
          },
        },
        onBearerActivity,
        resolveBearerIdentity: (b) => (b === 'good-bearer' ? { agentGroupId: 'g', sessionId: 's' } : null),
      }),
    );
    try {
      const res = await request(`${proxy.url}/test/v1/messages`, {
        headers: { 'x-api-key': 'good-bearer' },
      });
      expect(res.status).toBe(200);
      expect(onBearerActivity.mock.calls).toEqual([['good-bearer']]);
      expect(upstreamXApiKey).toBe('real-key');
      expect(upstreamXApiKey).not.toBe('good-bearer');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('accepts a valid bearer from Authorization: Bearer and forwards', async () => {
    process.env.BEARER_KEY = 'real-bearer-key';
    let upstreamAuth: string | undefined;
    const upstream = await startServer((req, res) => {
      upstreamAuth = req.headers.authorization as string;
      res.writeHead(204);
      res.end();
    });
    const proxy = await startServer(
      createCredentialProxyHandler({
        providers: {
          test: {
            upstream: upstream.url,
            auth: { type: 'bearer', envVar: 'BEARER_KEY' },
          },
        },
        resolveBearerIdentity: (b) => (b === 'good-bearer' ? { agentGroupId: 'g', sessionId: 's' } : null),
      }),
    );
    try {
      const res = await request(`${proxy.url}/test/v1/messages`, {
        headers: { authorization: 'Bearer good-bearer' },
      });
      expect(res.status).toBe(204);
      expect(upstreamAuth).toBe('Bearer real-bearer-key');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

function outlet(id: string, overrides: Partial<ApiOutlet> = {}): ApiOutlet {
  return {
    id,
    upstream: `http://placeholder/${id}`,
    authEnvVar: `${id.toUpperCase()}_KEY`,
    protocolFamily: 'anthropic',
    rpmLimit: null,
    fallbackOutletId: null,
    ...overrides,
  };
}

function makeRegistry(outlets: ApiOutlet[], defaultOutletId: string): OutletRegistry {
  const map = new Map<string, ApiOutlet>();
  for (const o of outlets) map.set(o.id, o);
  return { outlets: map };
}

describe('credential proxy — registry mode', () => {
  it('forwards a request via the outlet selected from the URL path', async () => {
    process.env.A_KEY = 'a-real-key';
    let capturedAuth: string | undefined;
    const upstream = await startServer((req, res) => {
      capturedAuth = req.headers['x-api-key'] as string | undefined;
      res.writeHead(200);
      res.end('ok');
    });
    const registry = makeRegistry([outlet('a', { upstream: upstream.url, authEnvVar: 'A_KEY' })], 'a');
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const res = await request(`${proxy.url}/a/v1/messages`);
      expect(res.status).toBe(200);
      expect(capturedAuth).toBe('a-real-key');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('falls back to the next same-family outlet when the primary bucket is exhausted', async () => {
    process.env.A_KEY = 'a-key';
    process.env.B_KEY = 'b-key';
    const aHits: string[] = [];
    const bHits: string[] = [];
    const upstreamA = await startServer((req, res) => {
      aHits.push((req.headers['x-api-key'] as string) ?? '');
      res.writeHead(200);
      res.end('a');
    });
    const upstreamB = await startServer((req, res) => {
      bHits.push((req.headers['x-api-key'] as string) ?? '');
      res.writeHead(200);
      res.end('b');
    });

    const registry = makeRegistry(
      [
        outlet('a', { upstream: upstreamA.url, authEnvVar: 'A_KEY', rpmLimit: 1, fallbackOutletId: 'b' }),
        outlet('b', { upstream: upstreamB.url, authEnvVar: 'B_KEY' }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const r1 = await request(`${proxy.url}/a/v1/messages`);
      const r2 = await request(`${proxy.url}/a/v1/messages`);
      expect(r1.body).toBe('a');
      expect(r2.body).toBe('b');
      expect(aHits).toHaveLength(1);
      expect(bHits).toHaveLength(1);
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it('returns 429 to the client when every outlet in the fallback chain is exhausted', async () => {
    process.env.A_KEY = 'a-key';
    process.env.B_KEY = 'b-key';
    const upstreamA = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('a');
    });
    const upstreamB = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('b');
    });

    const registry = makeRegistry(
      [
        outlet('a', { upstream: upstreamA.url, authEnvVar: 'A_KEY', rpmLimit: 1, fallbackOutletId: 'b' }),
        outlet('b', { upstream: upstreamB.url, authEnvVar: 'B_KEY', rpmLimit: 1 }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      await request(`${proxy.url}/a/v1/messages`);
      await request(`${proxy.url}/a/v1/messages`);
      const r3 = await request(`${proxy.url}/a/v1/messages`);
      expect(r3.status).toBe(429);
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it('skips a cross-family fallback node and continues from the chain end', async () => {
    process.env.A_KEY = 'a-key';
    process.env.C_KEY = 'c-key';
    const upstreamA = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('a');
    });
    const upstreamC = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('c');
    });

    const registry = makeRegistry(
      [
        outlet('a', { upstream: upstreamA.url, authEnvVar: 'A_KEY', rpmLimit: 1, fallbackOutletId: 'b' }),
        outlet('b', { protocolFamily: 'openai', fallbackOutletId: 'c' }),
        outlet('c', { upstream: upstreamC.url, authEnvVar: 'C_KEY' }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      await request(`${proxy.url}/a/v1/messages`);
      const r2 = await request(`${proxy.url}/a/v1/messages`);
      expect(r2.status).toBe(429);
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamC.close();
    }
  });

  it('passes upstream 429 through to the client and force-drains the bucket', async () => {
    process.env.A_KEY = 'a-key';
    process.env.B_KEY = 'b-key';
    const aResponse: 'success' | '429' = '429';
    const upstreamA = await startServer((_req, res) => {
      if (aResponse === '429') {
        res.writeHead(429, { 'content-type': 'text/plain' });
        res.end('upstream rate-limited');
      } else {
        res.writeHead(200);
        res.end('a-ok');
      }
    });
    const upstreamB = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('b-ok');
    });

    const registry = makeRegistry(
      [
        outlet('a', { upstream: upstreamA.url, authEnvVar: 'A_KEY', rpmLimit: 100, fallbackOutletId: 'b' }),
        outlet('b', { upstream: upstreamB.url, authEnvVar: 'B_KEY' }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const r1 = await request(`${proxy.url}/a/v1/messages`);
      expect(r1.status).toBe(429);
      expect(r1.body).toBe('upstream rate-limited');

      const r2 = await request(`${proxy.url}/a/v1/messages`);
      expect(r2.status).toBe(200);
      expect(r2.body).toBe('b-ok');
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it('refuses an outlet whose protocol family has no credential mapping', async () => {
    process.env.ZENMUX_API_KEY = 'real-zenmux-key';
    let upstreamHit = false;
    const upstream = await startServer((_req, res) => {
      upstreamHit = true;
      res.writeHead(200);
      res.end('ok');
    });
    const registry = makeRegistry(
      [
        outlet('zenmux-vertex', {
          upstream: upstream.url,
          authEnvVar: 'ZENMUX_API_KEY',
          protocolFamily: 'google' as never,
        }),
      ],
      'zenmux-vertex',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const res = await request(`${proxy.url}/zenmux-vertex/v1/models/x:generateContent`, {
        method: 'POST',
        headers: { 'x-api-key': 'container-bearer' },
        body: '{}',
      });
      expect(res.status).toBe(501);
      expect(res.body).toContain("protocol family 'google'");
      expect(upstreamHit).toBe(false);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('keeps Anthropic protocol headers while substituting a host-held OAuth bearer', async () => {
    let capturedHeaders: http.IncomingHttpHeaders = {};
    const upstream = await startServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200);
      res.end('ok');
    });
    const registry = makeRegistry(
      [
        outlet('claude-oauth', {
          upstream: upstream.url,
          authEnvVar: 'CLAUDE_CODE_OAUTH_TOKEN',
          protocolFamily: 'anthropic',
          upstreamAuth: 'bearer',
        }),
      ],
      'claude-oauth',
    );
    const proxy = await startServer(
      createCredentialProxyHandler({
        outletRegistry: registry,
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'host-setup-token' },
        resolveBearerIdentity: (bearer) =>
          bearer === 'per-container-caller' ? { agentGroupId: 'qa_agent', sessionId: 'session-1' } : null,
      }),
    );

    try {
      const res = await request(`${proxy.url}/claude-oauth/v1/messages?beta=true`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer per-container-caller',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect(capturedHeaders.authorization).toBe('Bearer host-setup-token');
      expect(capturedHeaders['x-api-key']).toBeUndefined();
      expect(capturedHeaders['x-goog-api-key']).toBeUndefined();
      expect(capturedHeaders['anthropic-beta']).toBe('oauth-2025-04-20');
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('strips a speculative x-goog-api-key before forwarding to an anthropic outlet', async () => {
    process.env.A_KEY = 'a-real-key';
    let capturedHeaders: http.IncomingHttpHeaders = {};
    const upstream = await startServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200);
      res.end('ok');
    });
    const registry = makeRegistry(
      [outlet('a', { upstream: upstream.url, authEnvVar: 'A_KEY', protocolFamily: 'anthropic' })],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const res = await request(`${proxy.url}/a/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': 'container-bearer', 'x-goog-api-key': 'container-bearer' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect(capturedHeaders['x-api-key']).toBe('a-real-key');
      expect(capturedHeaders['x-goog-api-key']).toBeUndefined();
      expect(capturedHeaders['authorization']).toBeUndefined();
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('strips a speculative x-goog-api-key before forwarding to an openai outlet', async () => {
    process.env.B_KEY = 'b-real-key';
    let capturedHeaders: http.IncomingHttpHeaders = {};
    const upstream = await startServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200);
      res.end('ok');
    });
    const registry = makeRegistry(
      [outlet('b', { upstream: upstream.url, authEnvVar: 'B_KEY', protocolFamily: 'openai' })],
      'b',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const res = await request(`${proxy.url}/b/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer container-bearer', 'x-goog-api-key': 'container-bearer' },
        body: '{}',
      });
      expect(res.status).toBe(200);
      expect(capturedHeaders['authorization']).toBe('Bearer b-real-key');
      expect(capturedHeaders['x-goog-api-key']).toBeUndefined();
      expect(capturedHeaders['x-api-key']).toBeUndefined();
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('terminates the client response when the upstream stream resets mid-body', async () => {
    process.env.A_KEY = 'a-key';
    vi.spyOn(log, 'error').mockImplementation(() => {});
    const upstream = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: partial\n\n');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const registry = makeRegistry([outlet('a', { upstream: upstream.url, authEnvVar: 'A_KEY' })], 'a');
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const seen: string[] = [];
      let clientStatus: number | undefined;
      const outcome = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('hung'), 3000);
        const settle = (what: string) => {
          clearTimeout(timer);
          resolve(what);
        };
        const clientReq = http.request(`${proxy.url}/a/v1/messages`, { method: 'POST' }, (clientRes) => {
          clientStatus = clientRes.statusCode;
          clientRes.on('data', (chunk: Buffer) => seen.push(chunk.toString('utf8')));
          clientRes.on('end', () => settle('ended'));
          clientRes.on('error', () => settle('errored'));
        });
        clientReq.on('error', () => settle('errored'));
        clientReq.end();
      });
      expect(outcome).not.toBe('hung');
      expect(seen.join('')).toContain('data: partial');
      expect(clientStatus).toBe(200);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('logs a warn breadcrumb when upstream 429 drains the bucket', async () => {
    process.env.A_KEY = 'a-key';
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const upstreamA = await startServer((_req, res) => {
      res.writeHead(429, { 'content-type': 'text/plain' });
      res.end('upstream rate-limited');
    });

    const registry = makeRegistry([outlet('a', { upstream: upstreamA.url, authEnvVar: 'A_KEY', rpmLimit: 100 })], 'a');
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const res = await request(`${proxy.url}/a/v1/messages`);
      expect(res.status).toBe(429);

      const drainCall = warnSpy.mock.calls.find(([msg]) => typeof msg === 'string' && msg.includes('429'));
      expect(drainCall).toBeDefined();
      expect(drainCall?.[1]).toMatchObject({ outletId: 'a' });
      expect((drainCall?.[1] as { path?: string }).path).toContain('/a/v1/messages');
    } finally {
      await proxy.close();
      await upstreamA.close();
    }
  });

  it('round-robins across pool credentials within the same outlet, never touching cross-outlet fallback', async () => {
    process.env.A_KEY_1 = 'a-real-key-1';
    process.env.A_KEY_2 = 'a-real-key-2';
    process.env.B_KEY = 'b-key';
    const aHits: string[] = [];
    const upstreamA = await startServer((req, res) => {
      aHits.push((req.headers['x-api-key'] as string) ?? '');
      res.writeHead(200);
      res.end('a');
    });
    const bHits: string[] = [];
    const upstreamB = await startServer((_req, res) => {
      bHits.push('hit');
      res.writeHead(200);
      res.end('b');
    });

    const registry = makeRegistry(
      [
        outlet('a', {
          upstream: upstreamA.url,
          authEnvVar: 'A_KEY_1',
          poolCredentialEnvVars: ['A_KEY_2'],
          fallbackOutletId: 'b',
        }),
        outlet('b', { upstream: upstreamB.url, authEnvVar: 'B_KEY' }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const r1 = await request(`${proxy.url}/a/v1/messages`);
      const r2 = await request(`${proxy.url}/a/v1/messages`);
      const r3 = await request(`${proxy.url}/a/v1/messages`);
      expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
      expect(aHits).toEqual(['a-real-key-1', 'a-real-key-2', 'a-real-key-1']);
      expect(bHits).toHaveLength(0);
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it('quarantines a pool credential on a terminal 401 and rotates to the other member of the same outlet — not cross-outlet fallback', async () => {
    process.env.A_KEY_1 = 'a-real-key-1';
    process.env.A_KEY_2 = 'a-real-key-2';
    process.env.B_KEY = 'b-key';
    const receivedKeys: string[] = [];
    const upstreamA = await startServer((req, res) => {
      const key = (req.headers['x-api-key'] as string) ?? '';
      receivedKeys.push(key);
      if (key === 'a-real-key-1') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"invalid_grant"}');
        return;
      }
      res.writeHead(200);
      res.end('a');
    });
    const bHits: string[] = [];
    const upstreamB = await startServer((_req, res) => {
      bHits.push('hit');
      res.writeHead(200);
      res.end('b');
    });

    const registry = makeRegistry(
      [
        outlet('a', {
          upstream: upstreamA.url,
          authEnvVar: 'A_KEY_1',
          poolCredentialEnvVars: ['A_KEY_2'],
          fallbackOutletId: 'b',
        }),
        outlet('b', { upstream: upstreamB.url, authEnvVar: 'B_KEY' }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const r1 = await request(`${proxy.url}/a/v1/messages`);
      expect(r1.status).toBe(401);

      const r2 = await request(`${proxy.url}/a/v1/messages`);
      expect(r2.status).toBe(200);

      const r3 = await request(`${proxy.url}/a/v1/messages`);
      expect(r3.status).toBe(200);

      expect(receivedKeys).toEqual(['a-real-key-1', 'a-real-key-2', 'a-real-key-2']);
      expect(bHits).toHaveLength(0);
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it('falls through to cross-outlet fallback once every credential in the pool is quarantined', async () => {
    process.env.A_KEY_1 = 'a-real-key-1';
    process.env.A_KEY_2 = 'a-real-key-2';
    process.env.B_KEY = 'b-key';
    const upstreamA = await startServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"invalid_grant"}');
    });
    const bHits: string[] = [];
    const upstreamB = await startServer((_req, res) => {
      bHits.push('hit');
      res.writeHead(200);
      res.end('b');
    });

    const registry = makeRegistry(
      [
        outlet('a', {
          upstream: upstreamA.url,
          authEnvVar: 'A_KEY_1',
          poolCredentialEnvVars: ['A_KEY_2'],
          fallbackOutletId: 'b',
        }),
        outlet('b', { upstream: upstreamB.url, authEnvVar: 'B_KEY' }),
      ],
      'a',
    );
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      await request(`${proxy.url}/a/v1/messages`);
      await request(`${proxy.url}/a/v1/messages`);
      const r3 = await request(`${proxy.url}/a/v1/messages`);
      expect(r3.status).toBe(200);
      expect(r3.body).toBe('b');
      expect(bHits).toHaveLength(1);
    } finally {
      await proxy.close();
      await upstreamA.close();
      await upstreamB.close();
    }
  });

  it('logs a warn breadcrumb (without the response body) when a credential is quarantined', async () => {
    process.env.A_KEY = 'a-key';
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const upstreamA = await startServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"invalid_grant","hint":"do-not-log-this-marker-xyz"}');
    });

    const registry = makeRegistry([outlet('a', { upstream: upstreamA.url, authEnvVar: 'A_KEY' })], 'a');
    const proxy = await startServer(createCredentialProxyHandler({ outletRegistry: registry }));

    try {
      const res = await request(`${proxy.url}/a/v1/messages`);
      expect(res.status).toBe(401);

      const quarantineCall = warnSpy.mock.calls.find(([msg]) => typeof msg === 'string' && msg.includes('quarantined'));
      expect(quarantineCall).toBeDefined();
      expect(quarantineCall?.[1]).toEqual({ outletId: 'a', envVar: 'A_KEY', reason: 'invalid_grant' });
      const allLoggedText = JSON.stringify(warnSpy.mock.calls);
      expect(allLoggedText).not.toContain('do-not-log-this-marker-xyz');
    } finally {
      await proxy.close();
      await upstreamA.close();
    }
  });
});
