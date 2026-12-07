import * as inspections from '../../extensions/problem-inspection/inspection-runner.js';
import { parseProductFailure } from '../../shared/i18n/product-errors.js';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as development from '../../extensions/development/store.js';

import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { createDevelopmentBoardRoute } from '../../extensions/development/board-route.js';
import { inspectionBoardRoute } from '../../extensions/problem-inspection/inspection-board-route.js';
import { loginRedirectLocation, resolvePublicListenerConfig } from './public-access.js';
import type { PublicRejectionLog, PublicRejectionReason } from './public-rejections.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import type { BoardRouteContext } from '../../shared/contracts/host-service.js';
import { isAgentOnlyWidgetWrite } from '../../extensions/widget-renderer/extension.js';
import {
  ACCESS_COOKIE,
  DashboardAuthGateway,
  RECENT_AUTH_MAX_AGE_SECONDS,
  type SessionProvider,
} from '../../shared/dashboard-auth/gateway.js';
import { FallbackAuthError, type FallbackAuthenticator } from '../../shared/dashboard-auth/fallbacks.js';
import {
  PasskeyVerificationError,
  type PasskeyAuthenticator,
  type PasskeyRequestContext,
  type PasskeySummary,
  type RegistrationAuthorization,
} from '../../shared/dashboard-auth/passkey.js';

const LOOPBACK = 'fixed-loopback-token';
const PUBLIC_HOST = 'nano.example.test';
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const WIDGET_ID = `widget_${'a'.repeat(32)}`;
const DEVICE: PasskeySummary = {
  credentialId: 'cred-1',
  deviceLabel: 'MacBook',
  createdAt: '2026-09-17T00:00:00.000Z',
  lastUsedAt: null,
};

const servers: RuntimeBoardServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

interface FakePasskeys extends PasskeyAuthenticator {
  registered: boolean;
  registrations: RegistrationAuthorization[];
  removed: string[];
  loginContexts: Array<PasskeyRequestContext | undefined>;
}

function fakePasskeys(registered: boolean): FakePasskeys {
  const fake: FakePasskeys = {
    origin: PUBLIC_ORIGIN,
    registered,
    registrations: [],
    removed: [],
    loginContexts: [],
    hasPasskeys: () => fake.registered,
    loginOptions: async () => ({ challenge: 'login-challenge' }) as never,
    verifyLogin: async (response, context) => {
      fake.loginContexts.push(context);
      if ((response as { id?: string })?.id !== 'cred-1') throw new PasskeyVerificationError('verification_failed');
      return 'operator';
    },
    registrationOptions: async (authorization) => {
      if (authorization.kind === 'enroll-code' && authorization.code !== 'good-code') {
        throw new PasskeyVerificationError('invalid_enroll_code');
      }
      return { challenge: 'register-challenge' } as never;
    },
    verifyRegistration: async (authorization) => {
      if (authorization.kind === 'enroll-code' && authorization.code !== 'good-code') {
        throw new PasskeyVerificationError('invalid_enroll_code');
      }
      fake.registrations.push(authorization);
      fake.registered = true;
      return DEVICE;
    },
    issueEnrollmentLink: () => ({ url: `${PUBLIC_ORIGIN}/runtime/passkey/enroll#code`, expiresAt: 1 }),
    list: () => (fake.registered ? [DEVICE] : []),
    syncState: () => ({
      rpId: PUBLIC_HOST,
      userId: 'dXNlcg',
      credentialIds: fake.registered ? [DEVICE.credentialId] : [],
    }),
    rename: () => true,
    remove: (credentialId) => {
      fake.removed.push(credentialId);
      return true;
    },
  };
  return fake;
}

interface FakeFallbacks extends FallbackAuthenticator {
  calls: string[];
}

const GOOD_RECOVERY = '0000-1111-2222-3333-4444-5555-6666';

function fakeFallbacks(): FakeFallbacks {
  const fake: FakeFallbacks = {
    calls: [],
    hasTotp: () => true,
    hasRecoveryCodes: () => true,
    status: () => ({
      available: true,
      totp: { enabled: true, enabledAt: '2026-10-23T00:00:00.000Z' },
      recovery: { unused: 9 },
    }),
    loginWithTotp: (code) => {
      fake.calls.push(`totp:${code}`);
      if (code === '999999') throw new FallbackAuthError('rate_limited');
      if (code !== '123456') throw new FallbackAuthError('invalid_code');
      return 'operator';
    },
    loginWithRecoveryCode: (code) => {
      fake.calls.push('recovery');
      if (code !== GOOD_RECOVERY) throw new FallbackAuthError('invalid_code');
      return 'operator';
    },
    beginTotpSetup: (actorId) => {
      fake.calls.push(`setup:${actorId}`);
      return { setupId: 'setup-1', otpauthUri: 'otpauth://totp/x', manualKey: 'AAAA', expiresAt: 1 };
    },
    confirmTotpSetup: (setupId, code) => {
      fake.calls.push(`confirm:${setupId}`);
      if (code !== '123456') throw new FallbackAuthError('invalid_code');
      return { recoveryCodes: [GOOD_RECOVERY] };
    },
    regenerateRecoveryCodes: (actorId) => {
      fake.calls.push(`regenerate:${actorId}`);
      return { recoveryCodes: [GOOD_RECOVERY] };
    },
  };
  return fake;
}

async function startBoard(options: { registered?: boolean; publicListener?: boolean } = {}) {
  const webDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-public-web-'));
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body>board</body></html>');
  const widgetCalls: string[] = [];
  const passkeys = fakePasskeys(options.registered ?? true);
  const fallbacks = fakeFallbacks();
  const audit: RecordAuditEventInput[] = [];
  const rejected: Array<{ reason: PublicRejectionReason; clientIp: string | null; pathname: string }> = [];
  const rejections: PublicRejectionLog = {
    record: (reason, clientIp, pathname) => rejected.push({ reason, clientIp, pathname }),
    close: () => {},
  };
  let clock = 1_800_000_000;
  const gateway = new DashboardAuthGateway({
    secret: crypto.randomBytes(32),
    isConfigured: () => passkeys.hasPasskeys(),
    now: () => clock,
    recordAudit: (input) => audit.push(input),
  });
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: LOOPBACK,
    localBrowserAuth: 'legacy',
    extensionRoutes: [
      ...['/widget/', '/api/widgets'].map((pathPrefix) => ({
        name: `widget${pathPrefix}`,
        pathPrefix,
        endpoints: [],
        publicDenied: isAgentOnlyWidgetWrite,
        async handle(
          method: string,
          _pathname: string,
          req: http.IncomingMessage,
          res: http.ServerResponse,
          context: BoardRouteContext,
        ) {
          widgetCalls.push(`${method} ${req.url} listener=${context.listener} token=${String(context.loopbackToken)}`);
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('widget');
          return true;
        },
      })),
      createDevelopmentBoardRoute({ accessToken: () => null }),
      inspectionBoardRoute,
    ],
    publicListener:
      options.publicListener === false
        ? undefined
        : { origin: new URL(PUBLIC_ORIGIN), port: 0, gateway, passkeys, fallbacks, rejections },
  });
  servers.push(board);
  const sessionCookie = gateway
    .startSession('operator')
    .setCookies.map((c) => c.split(';')[0])
    .join('; ');
  return {
    localPort: Number(new URL(board.url).port),
    publicPort: board.publicListenerUrl ? Number(new URL(board.publicListenerUrl).port) : 0,
    widgetCalls,
    passkeys,
    fallbacks,
    audit,
    rejected,
    sessionAs: (provider: SessionProvider) => ({
      host: PUBLIC_HOST,
      origin: PUBLIC_ORIGIN,
      cookie: gateway
        .startSession('operator', null, provider)
        .setCookies.map((c) => c.split(';')[0])
        .join('; '),
    }),
    advance: (seconds: number) => (clock += seconds),
    anonymous: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN },
    session: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN, cookie: sessionCookie },
    local: (port: number) => ({ host: `127.0.0.1:${port}`, 'x-nanoclaw-loopback-token': LOOPBACK }),
  };
}

function request(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}): Promise<{
  status: number;
  body: string;
  location?: string;
  setCookie: string[];
  contentType?: string;
  cacheControl?: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port: opts.port, path: opts.path, method: opts.method ?? 'GET', headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            location: res.headers.location,
            setCookie: res.headers['set-cookie'] ?? [],
            contentType: res.headers['content-type'],
            cacheControl: res.headers['cache-control'],
          }),
        );
      },
    );
    req.on('error', reject);
    if (opts.rawBody !== undefined) req.write(opts.rawBody);
    else if (opts.body !== undefined) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

describe('development approval website boundary', () => {
  it('requires public login, validates the shown request, and records the actual principal', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-http-'));
    const file = path.join(directory, 'development.sqlite');
    const store = new development.WorkStore(file);
    const item = store.create({
      title: 'review',
      kind: 'bug',
      module: 'workflow',
      purpose: 'website decision',
      impact: 'unblock',
      description: 'review plan',
      acceptance: ['works'],
    });
    const pending = store.design(
      item.id,
      { size: 'small', scope: ['src/'], plan: 'use website', topic: 'review' },
      'review',
    );
    store.close();
    const storePath = vi.spyOn(development, 'workStorePath').mockReturnValue(file);
    const open = vi
      .spyOn(development, 'openWorkStore')
      .mockImplementation((_root, options) => new development.WorkStore(file, { readonly: options?.readonly }));
    try {
      const board = await startBoard();
      const endpoint = `/api/runtime-board/development/${item.id}/approval`;
      const body = { requestId: pending.approval!.id, decision: 'approved' };
      expect(
        (
          await request({
            port: board.localPort,
            path: endpoint,
            method: 'POST',
            headers: board.local(board.localPort),
            body,
          })
        ).status,
      ).toBe(403);
      expect(
        (await request({ port: board.publicPort, path: endpoint, method: 'POST', headers: board.anonymous, body }))
          .status,
      ).toBe(401);
      expect(
        (
          await request({
            port: board.publicPort,
            path: endpoint,
            method: 'POST',
            headers: { ...board.session, origin: 'https://foreign.test' },
            body,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await request({
            port: board.publicPort,
            path: endpoint,
            method: 'POST',
            headers: board.session,
            body: { ...body, decidedBy: 'forged' },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await request({
            port: board.publicPort,
            path: endpoint,
            method: 'POST',
            headers: board.session,
            body: { ...body, requestId: 'stale' },
          })
        ).status,
      ).toBe(409);
      const accepted = await request({
        port: board.publicPort,
        path: endpoint,
        method: 'POST',
        headers: board.sessionAs('totp'),
        body,
      });
      expect(accepted.status).toBe(200);
      expect(JSON.parse(accepted.body).item).toMatchObject({
        status: 'ready',
        authorizedBy: 'operator',
        approval: { status: 'approved', decidedBy: 'operator' },
      });
      const queue = await request({
        port: board.publicPort,
        path: '/api/runtime-board/development/approvals',
        headers: board.session,
      });
      expect(queue.status).toBe(200);
      expect(JSON.parse(queue.body)).toEqual([]);
      const history = await request({
        port: board.publicPort,
        path: '/api/runtime-board/development/approvals?view=processed',
        headers: board.session,
      });
      expect(JSON.parse(history.body)).toHaveLength(1);
      const current = new development.WorkStore(file);
      const revised = current.design(
        item.id,
        { size: 'small', scope: ['src/'], plan: 'revised', topic: 'review' },
        'review again',
      );
      current.close();
      const rejected = await request({
        port: board.publicPort,
        path: endpoint,
        method: 'POST',
        headers: board.session,
        body: { requestId: revised.approval!.id, decision: 'rejected', reason: 'need changes' },
      });
      expect(rejected.status).toBe(200);
      expect(JSON.parse(rejected.body).item).toMatchObject({
        status: 'designed',
        authorizedBy: null,
        approval: { status: 'rejected', decidedBy: 'operator', reason: 'need changes' },
      });
    } finally {
      open.mockRestore();
      storePath.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('development condition website boundary', () => {
  it('lets only a website session confirm a user condition or waive one with a reason', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'condition-http-'));
    const file = path.join(directory, 'development.sqlite');
    const store = new development.WorkStore(file);
    const item = store.create({
      title: 'digest',
      kind: 'bug',
      module: 'email',
      purpose: 'window',
      impact: 'repeats',
      description: 'd',
      acceptance: [
        'code',
        { text: 'reads by period', check: 'user', label: 'Look at it' },
        { text: 'kept', check: 'user', label: 'Look at it' },
      ],
    });
    const pending = store.design(item.id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
    store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
    const report = {
      summary: 's',
      changes: [],
      evidence: ['e'],
      remaining: [],
      revision: 'a'.repeat(40),
      usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
    };
    for (const [role, agent] of [
      ['implementation', 'impl'],
      ['verification', 'review'],
    ] as const) {
      const session = `claude-1789500000000-${agent}`;
      store.recordSession({ id: session, tool: 'claude', cwd: directory, branch: 'main' });
      store.finish(
        store.claim({ itemId: item.id, role, agent, session, topic: 't', worktree: directory }).id,
        role === 'verification' ? { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] } : report,
      );
    }
    store.close();
    const storePath = vi.spyOn(development, 'workStorePath').mockReturnValue(file);
    const open = vi
      .spyOn(development, 'openWorkStore')
      .mockImplementation((_root, options) => new development.WorkStore(file, { readonly: options?.readonly }));
    try {
      const board = await startBoard();
      const confirm = `/api/runtime-board/development/${item.id}/conditions/c2/confirm`;
      const waive = `/api/runtime-board/development/${item.id}/conditions/c3/waive`;
      const post = (port: number, endpoint: string, headers: Record<string, string>, body: unknown = {}) =>
        request({ port, path: endpoint, method: 'POST', headers, body });
      expect((await post(board.localPort, confirm, board.local(board.localPort))).status).toBe(403);
      expect((await post(board.publicPort, confirm, board.anonymous)).status).toBe(401);
      expect((await post(board.publicPort, confirm, board.session, { by: 'forged' })).status).toBe(400);
      expect((await post(board.publicPort, waive, board.session, {})).status).toBe(400);
      expect(
        (await post(board.publicPort, `/api/runtime-board/development/${item.id}/conditions/c9/confirm`, board.session))
          .status,
      ).toBe(404);
      expect(
        (await post(board.publicPort, `/api/runtime-board/development/${item.id}/conditions/c1/confirm`, board.session))
          .status,
      ).toBe(409);
      const confirmed = await post(board.publicPort, confirm, board.session);
      expect(confirmed.status).toBe(200);
      expect(JSON.parse(confirmed.body).item.acceptance[1]).toMatchObject({
        state: 'met',
        evidence: { by: 'operator', origin: { channel: 'website' } },
      });
      const waived = await post(board.publicPort, waive, board.session, { reason: 'merged into the digest view' });
      expect(waived.status).toBe(200);
      expect(JSON.parse(waived.body).item).toMatchObject({ status: 'awaiting-integration' });
    } finally {
      open.mockRestore();
      storePath.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('resolvePublicListenerConfig', () => {
  it('is disabled when both values are empty', () => {
    expect(resolvePublicListenerConfig('', '', 3010)).toBeNull();
  });

  it('rejects half-configured, insecure, path-bearing, or port-sharing settings', () => {
    expect(() => resolvePublicListenerConfig(PUBLIC_ORIGIN, '', 3010)).toThrow(/set together/);
    expect(() => resolvePublicListenerConfig('', '3011', 3010)).toThrow(/set together/);
    expect(() => resolvePublicListenerConfig(`http://${PUBLIC_HOST}`, '3011', 3010)).toThrow(/https origin/);
    expect(() => resolvePublicListenerConfig(`${PUBLIC_ORIGIN}/runtime`, '3011', 3010)).toThrow(/https origin/);
    expect(() => resolvePublicListenerConfig(PUBLIC_ORIGIN, '3010', 3010)).toThrow(/must differ/);
  });

  it('accepts a bare https origin with a distinct port', () => {
    const config = resolvePublicListenerConfig(`${PUBLIC_ORIGIN}/`, '3011', 3010);
    expect(config?.origin.host).toBe(PUBLIC_HOST);
    expect(config?.port).toBe(3011);
  });
});

describe('loginRedirectLocation', () => {
  it('keeps same-site paths and drops protocol-relative targets', () => {
    expect(loginRedirectLocation(`/widget/${WIDGET_ID}`, '?x=1')).toBe(
      `/runtime/login?next=${encodeURIComponent(`/widget/${WIDGET_ID}?x=1`)}`,
    );
    expect(loginRedirectLocation('//evil.example', '')).toBe('/runtime/login');
  });
});

describe('listener entry gates', () => {
  it('refuses a non-loopback bind for the local listener', async () => {
    await expect(
      startRuntimeBoardServer({ host: '0.0.0.0', port: 0, webDistDir: os.tmpdir(), loopbackToken: LOOPBACK }),
    ).rejects.toThrow(/must bind a loopback address/);
  });

  it('leaves the local listener in trusted-local mode', async () => {
    const { localPort, local } = await startBoard();
    const session = await request({ port: localPort, path: '/api/auth/session', headers: local(localPort) });
    expect(session.status).toBe(200);
    expect(JSON.parse(session.body)).toMatchObject({ authenticated: true, provider: 'local' });
  });

  it('rejects any Host other than the configured public host, including loopback', async () => {
    const { publicPort } = await startBoard();
    for (const host of [`127.0.0.1:${publicPort}`, 'localhost', 'rebind.attacker.test']) {
      const res = await request({ port: publicPort, path: '/runtime/', headers: { host } });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'host_not_allowed' });
    }
  });

  it('never trusts local access or the loopback token on the public entry', async () => {
    const { publicPort } = await startBoard();
    const headers = { host: PUBLIC_HOST, 'x-nanoclaw-loopback-token': LOOPBACK };
    const session = await request({ port: publicPort, path: '/api/auth/session', headers });
    expect(JSON.parse(session.body)).toEqual({
      configured: true,
      authenticated: false,
      methods: { passkey: true, totp: false, recovery: false },
    });
    const snapshot = await request({ port: publicPort, path: '/api/runtime-board/snapshot', headers });
    expect(snapshot.status).toBe(401);
  });

  it('serves the panel modules on the public entry only with a website session', async () => {
    const { publicPort, anonymous, session } = await startBoard();
    const denied = await request({ port: publicPort, path: '/api/runtime-board/modules', headers: anonymous });
    expect(denied.status).toBe(401);
    const allowed = await request({ port: publicPort, path: '/api/runtime-board/modules', headers: session });
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.body)).toMatchObject({ modules: [] });
  });

  it('fails closed while no passkey is registered', async () => {
    const { publicPort, session } = await startBoard({ registered: false });
    const probe = await request({ port: publicPort, path: '/api/auth/session', headers: session });
    expect(JSON.parse(probe.body)).toEqual({ configured: false, authenticated: false });
    const snapshot = await request({ port: publicPort, path: '/api/runtime-board/snapshot', headers: session });
    expect(snapshot.status).toBe(503);
    expect(JSON.parse(snapshot.body)).toMatchObject({ error: 'dashboard_passkey_not_configured' });
  });

  it('serves the SPA shell without injecting the loopback token', async () => {
    const { publicPort } = await startBoard();
    const res = await request({ port: publicPort, path: '/runtime/', headers: { host: PUBLIC_HOST } });
    expect(res.status).toBe(200);
    expect(res.body).toContain('board');
    expect(res.body).not.toContain(LOOPBACK);
    expect(res.body).not.toContain('nanoclaw-loopback-token');
  });

  it('requires a matching Origin on state-changing requests, even with a session', async () => {
    const { publicPort, session } = await startBoard();
    for (const origin of [undefined, 'https://attacker.test']) {
      const headers: Record<string, string> = { host: PUBLIC_HOST, cookie: session.cookie };
      if (origin) headers.origin = origin;
      const res = await request({ port: publicPort, path: '/api/auth/logout', method: 'POST', headers });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'origin_not_allowed' });
    }
  });
});

describe('public widget access', () => {
  it('redirects an anonymous widget page to login and serves it with a session', async () => {
    const { publicPort, anonymous, session, widgetCalls } = await startBoard();
    const page = await request({
      port: publicPort,
      path: `/widget/${WIDGET_ID}`,
      headers: { ...anonymous, accept: 'text/html' },
    });
    expect(page.status).toBe(302);
    expect(page.location).toBe(`/runtime/login?next=${encodeURIComponent(`/widget/${WIDGET_ID}`)}`);
    expect(widgetCalls).toEqual([]);

    const authed = await request({
      port: publicPort,
      path: `/widget/${WIDGET_ID}`,
      headers: { ...session, accept: 'text/html', 'x-nanoclaw-loopback-token': 'client-supplied' },
    });
    expect(authed.status).toBe(200);
    expect(widgetCalls).toEqual([`GET /widget/${WIDGET_ID} listener=public token=null`]);
  });

  it('keeps send-prompt behind the session and never serves agent-only widget writes', async () => {
    const { publicPort, anonymous, session, widgetCalls } = await startBoard();
    const prompt = await request({
      port: publicPort,
      path: `/api/widgets/${WIDGET_ID}/send-prompt`,
      method: 'POST',
      headers: anonymous,
    });
    expect(prompt.status).toBe(401);

    for (const headers of [anonymous, session]) {
      const create = await request({
        port: publicPort,
        path: '/api/widgets',
        method: 'POST',
        headers: { ...headers, authorization: 'Bearer container-bearer' },
      });
      expect(create.status).toBe(404);
    }
    expect(widgetCalls).toEqual([]);
  });
});

describe('passkey login and registration routes', () => {
  it('issues secure session cookies after a verified login and rejects a failed one', async () => {
    const { publicPort, anonymous } = await startBoard();
    const options = await request({
      port: publicPort,
      path: '/api/auth/passkey/login/options',
      method: 'POST',
      headers: anonymous,
    });
    expect(options.status).toBe(200);

    const failed = await request({
      port: publicPort,
      path: '/api/auth/passkey/login/verify',
      method: 'POST',
      headers: anonymous,
      body: { response: { id: 'unknown' } },
    });
    expect(failed.status).toBe(401);
    expect(JSON.parse(failed.body)).toMatchObject({ error: 'invalid_passkey' });
    expect(failed.setCookie).toEqual([]);

    const ok = await request({
      port: publicPort,
      path: '/api/auth/passkey/login/verify',
      method: 'POST',
      headers: anonymous,
      body: { response: { id: 'cred-1' } },
    });
    expect(ok.status).toBe(200);
    expect(ok.setCookie.find((c) => c.startsWith(`${ACCESS_COOKIE}=`))).toMatch(/Secure; SameSite=Strict; Path=\//);
  });

  it('refuses anonymous registration and accepts a valid enrollment code', async () => {
    const { publicPort, anonymous, passkeys } = await startBoard({ registered: false });
    const anonymousOptions = await request({
      port: publicPort,
      path: '/api/auth/passkey/register/options',
      method: 'POST',
      headers: anonymous,
      body: {},
    });
    expect(anonymousOptions.status).toBe(401);

    const badCode = await request({
      port: publicPort,
      path: '/api/auth/passkey/register/verify',
      method: 'POST',
      headers: anonymous,
      body: { enrollCode: 'bad-code', response: {} },
    });
    expect(badCode.status).toBe(403);

    const enrolled = await request({
      port: publicPort,
      path: '/api/auth/passkey/register/verify',
      method: 'POST',
      headers: anonymous,
      body: { enrollCode: 'good-code', response: {}, deviceLabel: 'MacBook' },
    });
    expect(enrolled.status).toBe(200);
    expect(passkeys.registrations).toEqual([{ kind: 'enroll-code', code: 'good-code' }]);
    expect(enrolled.setCookie.some((c) => c.startsWith(`${ACCESS_COOKIE}=`))).toBe(true);
  });

  it('rate-limits the unauthenticated ceremony endpoints', async () => {
    const { publicPort, anonymous } = await startBoard();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) {
      const res = await request({
        port: publicPort,
        path: '/api/auth/passkey/login/options',
        method: 'POST',
        headers: anonymous,
      });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses[30]).toBe(429);
  });
});

describe('passkey device management', () => {
  it('lists and renames devices locally but rejects enrollment links and removal even with the local SPA token', async () => {
    const { localPort, local, passkeys } = await startBoard();
    const list = await request({ port: localPort, path: '/api/auth/passkeys', headers: local(localPort) });
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body)).toEqual({ passkeys: [DEVICE] });
    const renamed = await request({
      port: localPort,
      path: '/api/auth/passkeys/cred-1',
      method: 'PATCH',
      headers: local(localPort),
      body: { deviceLabel: 'Demo laptop' },
    });
    expect(renamed.status).toBe(200);
    expect(JSON.parse(renamed.body)).toEqual({ ok: true });
    const link = await request({
      port: localPort,
      path: '/api/auth/passkeys/enroll-link',
      method: 'POST',
      headers: local(localPort),
    });
    expect(link.status).toBe(403);
    const removal = await request({
      port: localPort,
      path: '/api/auth/passkeys/cred-1',
      method: 'DELETE',
      headers: local(localPort),
    });
    expect(removal.status).toBe(403);
    for (const denied of [link, removal]) {
      expect(denied.contentType).toBe('application/json');
      expect(denied.setCookie).toEqual([]);
      const parsed = JSON.parse(denied.body);
      expect(parsed.error).toBe('reauth_required');
      expect(Object.keys(parsed).sort()).toEqual(['error', 'errorCode', 'errorMessage']);
      expect(parseProductFailure({ code: parsed.errorCode, message: parsed.errorMessage })?.code).toBe(
        'auth_reauth_required',
      );
    }
    expect(passkeys.removed).toEqual([]);
  });

  it('requires a session on the public listener', async () => {
    const { publicPort, anonymous, session, passkeys } = await startBoard();
    const denied = await request({
      port: publicPort,
      path: '/api/auth/passkeys/cred-1',
      method: 'DELETE',
      headers: anonymous,
    });
    expect(denied.status).toBe(401);
    expect(passkeys.removed).toEqual([]);

    const removed = await request({
      port: publicPort,
      path: '/api/auth/passkeys/cred-1',
      method: 'DELETE',
      headers: session,
    });
    expect(removed.status).toBe(200);
    expect(passkeys.removed).toEqual(['cred-1']);
  });

  it('asks for a recent passkey before issuing a link, removing a device or adding one by session', async () => {
    const { publicPort, localPort, local, session, passkeys, advance } = await startBoard();
    advance(RECENT_AUTH_MAX_AGE_SECONDS + 1);
    const list = await request({ port: publicPort, path: '/api/auth/passkeys', headers: session });
    expect(list.status).toBe(200);
    const renamed = await request({
      port: publicPort,
      path: '/api/auth/passkeys/cred-1',
      method: 'PATCH',
      headers: session,
      body: { deviceLabel: 'Laptop' },
    });
    expect(renamed.status).toBe(200);

    for (const call of [
      { path: '/api/auth/passkeys/enroll-link', method: 'POST' },
      { path: '/api/auth/passkeys/cred-1', method: 'DELETE' },
      { path: '/api/auth/passkey/register/options', method: 'POST', body: {} },
    ]) {
      const res = await request({ port: publicPort, headers: session, ...call });
      expect(res.status, call.path).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'reauth_required' });
    }
    expect(passkeys.removed).toEqual([]);

    const link = await request({
      port: localPort,
      path: '/api/auth/passkeys/enroll-link',
      method: 'POST',
      headers: local(localPort),
    });
    expect(link.status).toBe(403);

    const login = await request({
      port: publicPort,
      path: '/api/auth/passkey/login/verify',
      method: 'POST',
      headers: session,
      body: { response: { id: 'cred-1' } },
    });
    const fresh = { ...session, cookie: login.setCookie.map((c) => c.split(';')[0]).join('; ') };
    const issued = await request({
      port: publicPort,
      path: '/api/auth/passkeys/enroll-link',
      method: 'POST',
      headers: fresh,
    });
    expect(issued.status).toBe(200);
  });

  it('reports that passkeys are unavailable without a public listener', async () => {
    const { localPort, local } = await startBoard({ publicListener: false });
    const list = await request({ port: localPort, path: '/api/auth/passkeys', headers: local(localPort) });
    expect(list.status).toBe(409);
    expect(JSON.parse(list.body)).toMatchObject({ error: 'public_listener_not_configured' });
  });
});

describe('public request records', () => {
  it('records the tunnel-reported client address on passkey audits and drops malformed values', async () => {
    const { publicPort, anonymous, passkeys, audit } = await startBoard();
    const login = await request({
      port: publicPort,
      path: '/api/auth/passkey/login/verify',
      method: 'POST',
      headers: { ...anonymous, 'cf-connecting-ip': '203.0.113.9' },
      body: { response: { id: 'cred-1' } },
    });
    expect(login.status).toBe(200);
    expect(passkeys.loginContexts).toEqual([{ clientIp: '203.0.113.9' }]);
    expect(audit.filter((a) => a.action === 'dashboard_login').at(-1)?.metadata).toEqual({
      clientIp: '203.0.113.9',
      provider: 'passkey',
    });

    await request({
      port: publicPort,
      path: '/api/auth/passkey/login/verify',
      method: 'POST',
      headers: { ...anonymous, 'cf-connecting-ip': '<script>' },
      body: { response: { id: 'cred-1' } },
    });
    expect(passkeys.loginContexts[1]).toEqual({ clientIp: null });
  });

  it('tallies turned-away requests with their address and path, but not served ones', async () => {
    const { publicPort, anonymous, session, rejected } = await startBoard();
    await request({
      port: publicPort,
      path: '/api/runtime-board/snapshot?x=1',
      headers: { ...anonymous, 'cf-connecting-ip': '198.51.100.7' },
    });
    await request({ port: publicPort, path: '/api/runtime-board/snapshot', headers: { host: 'evil.test' } });
    await request({ port: publicPort, path: '/api/auth/passkeys', headers: session });
    expect(rejected).toEqual([
      { reason: 'unauthenticated', clientIp: '198.51.100.7', pathname: '/api/runtime-board/snapshot' },
      { reason: 'host', clientIp: null, pathname: '/api/runtime-board/snapshot' },
    ]);
  });
});

describe('known passkey HTTP failures preserve protocol and privacy', () => {
  const cases = [
    ['public host', 'GET', '/api/auth/session', 403, 'host_not_allowed', 'auth_host_not_allowed'],
    ['public origin', 'POST', '/api/auth/logout', 403, 'origin_not_allowed', 'auth_origin_not_allowed'],
    ['unauthenticated', 'GET', '/api/auth/passkeys', 401, 'unauthenticated', 'auth_unauthenticated'],
    [
      'unconfigured gate',
      'GET',
      '/api/auth/passkeys',
      503,
      'dashboard_passkey_not_configured',
      'passkey_not_configured',
    ],
    ['session exception', 'GET', '/api/auth/session', 500, 'session_check_failed', 'auth_session_check_failed'],
    ['gate exception', 'GET', '/api/auth/passkeys', 500, 'session_check_failed', 'auth_session_check_failed'],
    ['session method', 'POST', '/api/auth/session', 405, 'method_not_allowed', 'request_method_not_allowed'],
    ['logout method', 'GET', '/api/auth/logout', 405, 'method_not_allowed', 'request_method_not_allowed'],
    ['logout audit', 'POST', '/api/auth/logout', 500, 'logout_failed', 'auth_logout_failed'],
    [
      'ceremony method',
      'GET',
      '/api/auth/passkey/login/options',
      405,
      'method_not_allowed',
      'request_method_not_allowed',
    ],
    [
      'login unconfigured',
      'POST',
      '/api/auth/passkey/login/options',
      503,
      'dashboard_passkey_not_configured',
      'passkey_not_configured',
    ],
    [
      'login verification',
      'POST',
      '/api/auth/passkey/login/verify',
      401,
      'invalid_passkey',
      'passkey_verification_failed',
    ],
    ['login storage', 'POST', '/api/auth/passkey/login/options', 500, 'passkey_request_failed', 'passkey_login_failed'],
    [
      'registration unauthorized',
      'POST',
      '/api/auth/passkey/register/options',
      401,
      'unauthenticated',
      'auth_unauthenticated',
    ],
    [
      'registration recent',
      'POST',
      '/api/auth/passkey/register/options',
      403,
      'reauth_required',
      'auth_reauth_required',
    ],
    [
      'registration link',
      'POST',
      '/api/auth/passkey/register/options',
      403,
      'invalid_enroll_code',
      'passkey_invalid_enroll_code',
    ],
    [
      'registration storage',
      'POST',
      '/api/auth/passkey/register/options',
      500,
      'passkey_request_failed',
      'passkey_registration_failed',
    ],
    ['list storage', 'GET', '/api/auth/passkeys', 500, 'passkey_request_failed', 'passkey_list_failed'],
    [
      'link storage',
      'POST',
      '/api/auth/passkeys/enroll-link',
      500,
      'passkey_request_failed',
      'passkey_enroll_link_failed',
    ],
    ['remove storage', 'DELETE', '/api/auth/passkeys/cred-1', 500, 'passkey_request_failed', 'passkey_remove_failed'],
    ['rename storage', 'PATCH', '/api/auth/passkeys/cred-1', 500, 'passkey_request_failed', 'passkey_rename_failed'],
    ['rename body', 'PATCH', '/api/auth/passkeys/cred-1', 400, 'invalid_body', 'passkey_invalid_request'],
    ['remove missing', 'DELETE', '/api/auth/passkeys/cred-1', 404, 'not_found', 'passkey_not_found'],
    ['rename missing', 'PATCH', '/api/auth/passkeys/cred-1', 404, 'not_found', 'passkey_not_found'],
    ['management route', 'GET', '/api/auth/passkeys/not/a/record', 404, 'not_found', 'request_not_found'],
    ['management method', 'POST', '/api/auth/passkeys', 405, 'method_not_allowed', 'request_method_not_allowed'],
    ['extension hidden', 'POST', '/api/widgets', 404, 'not_found', 'request_not_found'],
  ] as const;
  it.each(cases)(
    '%s keeps its status/error and attaches its exact product meaning',
    async (name, method, route, status, error, code) => {
      const board = await startBoard();
      let headers: Record<string, string> = { ...board.session };
      let body: unknown = { deviceLabel: 'Demo device' };
      if (['unauthenticated', 'registration unauthorized'].includes(name)) headers = { ...board.anonymous };
      if (name === 'public host') headers.host = 'other.example.test';
      if (name === 'public origin') headers.origin = 'https://other.example.test';
      if (['unconfigured gate', 'login unconfigured'].includes(name)) board.passkeys.registered = false;
      if (name === 'registration recent') board.advance(RECENT_AUTH_MAX_AGE_SECONDS + 1);
      if (name === 'registration link') body = { enrollCode: 'invalid-demo-code' };
      if (name === 'registration storage') {
        body = { enrollCode: 'good-code' };
        board.passkeys.registrationOptions = async () => {
          throw new Error('private storage text');
        };
      }
      if (name === 'session exception' || name === 'gate exception')
        board.passkeys.hasPasskeys = () => {
          throw new Error('private store');
        };
      if (name === 'logout audit')
        board.audit.push = () => {
          throw new Error('private audit');
        };
      if (name === 'login storage')
        board.passkeys.loginOptions = async () => {
          throw new Error('private storage');
        };
      if (name === 'list storage')
        board.passkeys.list = () => {
          throw new Error('private storage');
        };
      if (name === 'link storage')
        board.passkeys.issueEnrollmentLink = () => {
          throw new Error('private audit');
        };
      if (name === 'remove storage')
        board.passkeys.remove = () => {
          throw new Error('private audit');
        };
      if (name === 'rename storage')
        board.passkeys.rename = () => {
          throw new Error('private audit');
        };
      if (name === 'rename body') body = { deviceLabel: 12 };
      if (name === 'remove missing') board.passkeys.remove = () => false;
      if (name === 'rename missing') board.passkeys.rename = () => false;
      const response = await request({
        port: board.publicPort,
        path: route,
        method,
        headers,
        body: method === 'POST' || method === 'PATCH' ? body : undefined,
      });
      expect(response.status).toBe(status);
      expect(response.contentType).toBe('application/json');
      expect(response.setCookie).toEqual([]);
      const parsed = JSON.parse(response.body);
      expect(parsed.error).toBe(error);
      expect(Object.keys(parsed).sort()).toEqual(['error', 'errorCode', 'errorMessage']);
      expect(parseProductFailure({ code: parsed.errorCode, message: parsed.errorMessage })?.code).toBe(code);
      expect(response.body).not.toContain('private');
    },
  );

  it('answers a credential the server does not accept apart from other failures, without cookies', async () => {
    const board = await startBoard();
    board.passkeys.verifyLogin = async () => {
      throw new PasskeyVerificationError('unknown_credential');
    };
    const unknown = await request({
      port: board.publicPort,
      path: '/api/auth/passkey/login/verify',
      method: 'POST',
      headers: board.anonymous,
      body: { response: { id: 'demo' } },
    });
    expect(unknown.status).toBe(401);
    expect(JSON.parse(unknown.body)).toMatchObject({
      error: 'unknown_credential',
      errorCode: 'passkey_unknown_credential',
    });
    expect(unknown.setCookie).toEqual([]);
  });

  it('keeps every other private verification reason merged and cookie-free', async () => {
    const board = await startBoard();
    for (const reason of ['verification_failed', 'not_verified'] as const) {
      board.passkeys.verifyLogin = async () => {
        throw new PasskeyVerificationError(reason);
      };
      const response = await request({
        port: board.publicPort,
        path: '/api/auth/passkey/login/verify',
        method: 'POST',
        headers: board.anonymous,
        body: { response: { id: 'demo' } },
      });
      expect(response.status).toBe(401);
      expect(JSON.parse(response.body)).toMatchObject({
        error: 'invalid_passkey',
        errorCode: 'passkey_verification_failed',
      });
      expect(response.body).not.toContain('unknown_credential');
      expect(response.body).not.toContain('not_verified');
      expect(response.setCookie).toEqual([]);
    }
  });
  it('adds semantic metadata to the ceremony rate limit', async () => {
    const board = await startBoard();
    let response;
    for (let i = 0; i < 31; i++)
      response = await request({
        port: board.publicPort,
        path: '/api/auth/passkey/login/options',
        method: 'POST',
        headers: board.anonymous,
      });
    expect(response?.status).toBe(429);
    expect(JSON.parse(response!.body)).toMatchObject({ error: 'too_many_requests', errorCode: 'passkey_rate_limited' });
  });
  it('preserves loopback gates, management unavailable, and local text/plain 405s', async () => {
    const board = await startBoard({ publicListener: false });
    for (const [headers, error, code] of [
      [{ host: 'other.example.test' }, 'host_not_allowed', 'auth_host_not_allowed'],
      [{ host: `127.0.0.1:${board.localPort}` }, 'invalid_loopback_token', 'auth_loopback_token_invalid'],
    ] as const) {
      const response = await request({ port: board.localPort, path: '/api/auth/session', headers });
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({ error, errorCode: code });
    }
    const list = await request({
      port: board.localPort,
      path: '/api/auth/passkeys',
      headers: board.local(board.localPort),
    });
    expect(list.status).toBe(409);
    expect(JSON.parse(list.body)).toMatchObject({
      error: 'public_listener_not_configured',
      errorCode: 'passkey_management_unavailable',
    });
    for (const [path, method] of [
      ['/api/auth/session', 'POST'],
      ['/api/auth/logout', 'GET'],
    ]) {
      const response = await request({ port: board.localPort, path, method, headers: board.local(board.localPort) });
      expect(response.status).toBe(405);
      expect(response.contentType).toBe('text/plain; charset=utf-8');
      expect(response.body).toBe('method not allowed');
    }
  });
});

it('keeps malformed JSON at invalid_body and survives session storage exceptions', async () => {
  const board = await startBoard();
  const malformed = await request({
    port: board.publicPort,
    path: '/api/auth/passkeys/cred-1',
    method: 'PATCH',
    headers: board.session,
    rawBody: '{not-json',
  });
  expect(malformed.status).toBe(400);
  expect(JSON.parse(malformed.body)).toMatchObject({ error: 'invalid_body', errorCode: 'passkey_invalid_request' });
  board.passkeys.hasPasskeys = () => {
    throw new Error('private storage');
  };
  const failed = await request({ port: board.publicPort, path: '/api/auth/session', headers: board.anonymous });
  expect(failed.status).toBe(500);
  board.passkeys.hasPasskeys = () => true;
  const recovered = await request({ port: board.publicPort, path: '/api/auth/session', headers: board.anonymous });
  expect(recovered.status).toBe(200);
  expect(JSON.parse(recovered.body)).toEqual({
    configured: true,
    authenticated: false,
    methods: { passkey: true, totp: false, recovery: false },
  });
});
it.each(['login', 'register'] as const)(
  'does not issue cookies when %s session audit fails after verification',
  async (flow) => {
    const board = await startBoard();
    board.audit.push = () => {
      throw new Error('private audit');
    };
    const body =
      flow === 'login'
        ? { response: { id: 'cred-1' } }
        : { enrollCode: 'good-code', response: { id: 'demo' }, deviceLabel: 'Demo device' };
    const response = await request({
      port: board.publicPort,
      path: `/api/auth/passkey/${flow}/verify`,
      method: 'POST',
      headers: board.anonymous,
      body,
    });
    expect(response.status).toBe(500);
    expect(response.setCookie).toEqual([]);
    expect(JSON.parse(response.body)).toMatchObject({
      error: 'passkey_request_failed',
      errorCode: flow === 'login' ? 'passkey_login_failed' : 'passkey_registration_failed',
    });
    expect(response.body).not.toContain('private');
  },
);

describe('authenticator and recovery-code sign-in', () => {
  it.each([
    ['totp', { code: '123456' }],
    ['recovery', { code: GOOD_RECOVERY }],
  ] as const)('signs in with %s and records it as the session provider', async (flow, body) => {
    const board = await startBoard();
    const login = await request({
      port: board.publicPort,
      path: `/api/auth/${flow}/login`,
      method: 'POST',
      headers: board.anonymous,
      body,
    });
    expect(login.status).toBe(200);
    expect(login.setCookie).toHaveLength(2);
    const cookie = login.setCookie.map((c) => c.split(';')[0]).join('; ');
    const session = await request({
      port: board.publicPort,
      path: '/api/auth/session',
      headers: { ...board.anonymous, cookie },
    });
    expect(JSON.parse(session.body)).toMatchObject({ authenticated: true, provider: flow });
    expect(board.audit.filter((a) => a.action === 'dashboard_login').at(-1)?.metadata).toMatchObject({
      provider: flow,
    });
  });

  it('works with no passkey registered', async () => {
    const board = await startBoard({ registered: false });
    const login = await request({
      port: board.publicPort,
      path: '/api/auth/totp/login',
      method: 'POST',
      headers: board.anonymous,
      body: { code: '123456' },
    });
    expect(login.status).toBe(200);
    const passkeyOptions = await request({
      port: board.publicPort,
      path: '/api/auth/passkey/login/options',
      method: 'POST',
      headers: board.anonymous,
    });
    expect(passkeyOptions.status).toBe(503);
  });

  it.each([
    ['totp', '000000', 401, 'invalid_code', 'auth_totp_invalid'],
    ['totp', '999999', 429, 'too_many_failures', 'auth_code_rate_limited'],
    ['recovery', 'wrong', 401, 'invalid_code', 'auth_recovery_code_invalid'],
  ] as const)('answers a failed %s sign-in without cookies', async (flow, code, status, error, errorCode) => {
    const board = await startBoard();
    const response = await request({
      port: board.publicPort,
      path: `/api/auth/${flow}/login`,
      method: 'POST',
      headers: board.anonymous,
      body: { code },
    });
    expect(response.status).toBe(status);
    expect(response.setCookie).toEqual([]);
    expect(JSON.parse(response.body)).toMatchObject({ error, errorCode });
    expect(response.body).not.toContain(code === 'wrong' ? GOOD_RECOVERY : '123456');
  });

  it('requires a matching Origin and POST, and counts against the ceremony limit', async () => {
    const board = await startBoard();
    const foreign = await request({
      port: board.publicPort,
      path: '/api/auth/totp/login',
      method: 'POST',
      headers: { ...board.anonymous, origin: 'https://foreign.test' },
      body: { code: '123456' },
    });
    expect(foreign.status).toBe(403);
    const get = await request({ port: board.publicPort, path: '/api/auth/totp/login', headers: board.anonymous });
    expect(get.status).toBe(405);
    let last;
    for (let i = 0; i < 31; i += 1)
      last = await request({
        port: board.publicPort,
        path: '/api/auth/recovery/login',
        method: 'POST',
        headers: board.anonymous,
        body: { code: 'wrong' },
      });
    expect(last!.status).toBe(429);
    expect(board.fallbacks.calls.filter((c) => c === 'recovery')).toHaveLength(30);
  });
});

describe('authenticator binding and recovery-code management', () => {
  const writes = [
    ['/api/auth/totp/setup', {}],
    ['/api/auth/totp/confirm', { setupId: 'setup-1', code: '123456' }],
    ['/api/auth/recovery/regenerate', {}],
  ] as const;

  it.each(writes)('%s needs a recent sign-in by any method', async (path, body) => {
    const board = await startBoard();
    const anonymous = await request({ port: board.publicPort, path, method: 'POST', headers: board.anonymous, body });
    expect(anonymous.status).toBe(401);

    const stale = board.sessionAs('recovery');
    board.advance(RECENT_AUTH_MAX_AGE_SECONDS + 1);
    const refused = await request({ port: board.publicPort, path, method: 'POST', headers: stale, body });
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error).toBe('reauth_required');

    const fresh = await request({
      port: board.publicPort,
      path,
      method: 'POST',
      headers: board.sessionAs('recovery'),
      body,
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body).toContain(path === '/api/auth/totp/setup' ? 'otpauth://' : GOOD_RECOVERY);
  });

  it.each(writes)('%s cannot be written from the loopback listener', async (path, body) => {
    const board = await startBoard();
    const response = await request({
      port: board.localPort,
      path,
      method: 'POST',
      headers: board.local(board.localPort),
      body,
    });
    expect(response.status).toBe(403);
    expect(board.fallbacks.calls).toEqual([]);
  });

  it('answers a wrong confirmation code as a form error, not a lost session', async () => {
    const board = await startBoard();
    const response = await request({
      port: board.publicPort,
      path: '/api/auth/totp/confirm',
      method: 'POST',
      headers: board.sessionAs('passkey'),
      body: { setupId: 'setup-1', code: '000000' },
    });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body).errorCode).toBe('auth_totp_invalid');
  });

  it('serves status to both listeners', async () => {
    const board = await startBoard();
    for (const [port, headers] of [
      [board.publicPort, board.session],
      [board.localPort, board.local(board.localPort)],
    ] as const) {
      const response = await request({ port, path: '/api/auth/fallbacks', headers });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ totp: { enabled: true }, recovery: { unused: 9 } });
    }
  });
});

describe('accepted passkey set for credential-manager cleanup', () => {
  it('is served only to a signed-in public session, uncached', async () => {
    const board = await startBoard();
    const anonymous = await request({
      port: board.publicPort,
      path: '/api/auth/passkeys/sync',
      headers: board.anonymous,
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).not.toContain(DEVICE.credentialId);

    const local = await request({
      port: board.localPort,
      path: '/api/auth/passkeys/sync',
      headers: board.local(board.localPort),
    });
    expect(local.status).toBe(404);

    const signedIn = await request({ port: board.publicPort, path: '/api/auth/passkeys/sync', headers: board.session });
    expect(signedIn.status).toBe(200);
    expect(signedIn.cacheControl).toBe('no-store');
    expect(JSON.parse(signedIn.body)).toEqual({ rpId: PUBLIC_HOST, userId: 'dXNlcg', credentialIds: ['cred-1'] });

    const session = await request({ port: board.publicPort, path: '/api/auth/session', headers: board.session });
    expect(session.body).not.toContain(DEVICE.credentialId);
  });
});

it('allows manual problem inspection only through an owner passkey session', async () => {
  const enqueue = vi.spyOn(inspections, 'requestInspection').mockReturnValue({ status: 'running' });
  try {
    const board = await startBoard();
    const endpoint = '/api/runtime-board/issues/synthetic-issue/inspection';
    expect(
      (await request({ port: board.localPort, path: endpoint, method: 'POST', headers: board.local(board.localPort) }))
        .status,
    ).toBe(403);
    expect(
      (await request({ port: board.publicPort, path: endpoint, method: 'POST', headers: board.anonymous })).status,
    ).toBe(401);
    expect(
      (
        await request({
          port: board.publicPort,
          path: endpoint,
          method: 'POST',
          headers: { ...board.session, origin: 'https://foreign.test' },
        })
      ).status,
    ).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      (await request({ port: board.publicPort, path: endpoint, method: 'POST', headers: board.session })).status,
    ).toBe(202);
    expect(enqueue).toHaveBeenCalledOnce();
  } finally {
    enqueue.mockRestore();
  }
});

it('rejects a malformed inspection path with a response', async () => {
  const board = await startBoard();
  const result = await request({
    port: board.localPort,
    path: '/api/runtime-board/issues/%ZZ/inspection',
    headers: board.local(board.localPort),
  });
  expect(result.status).toBe(400);
});
