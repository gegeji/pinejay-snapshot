import crypto from 'crypto';
import { describe, expect, it } from 'vitest';

import type { RecordAuditEventInput } from '../db/audit-events.js';
import {
  ACCESS_COOKIE,
  ACCESS_TTL_SECONDS,
  DashboardAuthGateway,
  RECENT_AUTH_MAX_AGE_SECONDS,
  REFRESH_COOKIE,
  createDashboardAuthGateway,
  decodeDashboardAuthSecret,
} from './gateway.js';
import { issueSessionToken } from './session-token.js';

const SECRET = crypto.randomBytes(32);

function makeGateway(over: Partial<ConstructorParameters<typeof DashboardAuthGateway>[0]> = {}) {
  const audit: RecordAuditEventInput[] = [];
  let clock = 1_800_000_000;
  const gateway = new DashboardAuthGateway({
    secret: SECRET,
    isConfigured: () => true,
    now: () => clock,
    recordAudit: (input) => audit.push(input),
    ...over,
  });
  return { gateway, audit, advance: (seconds: number) => (clock += seconds), setClock: (v: number) => (clock = v) };
}

function cookieValue(setCookie: string, name: string): string {
  const m = new RegExp(`${name}=([^;]+)`).exec(setCookie);
  if (!m) throw new Error(`cookie ${name} not found in ${setCookie}`);
  return decodeURIComponent(m[1]);
}

describe('DashboardAuthGateway — fail-closed', () => {
  it('reports not configured and refuses while no passkey is registered', () => {
    const { gateway } = makeGateway({ isConfigured: () => false });
    expect(gateway.configured).toBe(false);
    expect(gateway.authenticate({}).status).toBe('not-configured');
    expect(gateway.sessionInfo({})).toEqual({ configured: false, authenticated: false });
  });

  it('is unauthenticated without a session cookie once configured', () => {
    const { gateway } = makeGateway();
    expect(gateway.authenticate({}).status).toBe('unauthenticated');
    expect(gateway.sessionInfo({})).toEqual({
      configured: true,
      authenticated: false,
      methods: { passkey: true, totp: false, recovery: false },
    });
  });
});

describe('DashboardAuthGateway — session start', () => {
  it('sets secure access + refresh cookies and audits actor_kind=user', () => {
    const { gateway, audit } = makeGateway();
    const result = gateway.startSession('operator');
    expect(result.setCookies).toHaveLength(2);
    for (const cookie of result.setCookies) {
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie).toContain('Path=/;');
    }
    expect(result.setCookies[0]).toContain(`${ACCESS_COOKIE}=`);
    expect(result.setCookies[1]).toContain(`${REFRESH_COOKIE}=`);

    const success = audit.find((a) => a.action === 'dashboard_login' && a.status === 'succeeded');
    expect(success).toMatchObject({ actorKind: 'user', actorId: 'operator', targetKind: 'dashboard_session' });
  });

  it('does not issue cookies when the audit write fails', () => {
    const { gateway } = makeGateway({
      recordAudit: () => {
        throw new Error('audit unavailable');
      },
    });
    expect(() => gateway.startSession('operator')).toThrow('audit unavailable');
  });

  it('authenticates a request carrying a freshly issued access cookie', () => {
    const { gateway } = makeGateway();
    const { setCookies } = gateway.startSession('operator');
    const at = cookieValue(setCookies[0], ACCESS_COOKIE);
    const outcome = gateway.authenticate({ cookie: `${ACCESS_COOKIE}=${at}` });
    expect(outcome.status).toBe('allow');
    if (outcome.status === 'allow')
      expect(outcome.principal).toMatchObject({ username: 'operator', provider: 'passkey' });
  });

  it('rejects a cookie signed with a different secret', () => {
    const { gateway } = makeGateway();
    const other = makeGateway({ secret: crypto.randomBytes(32) }).gateway;
    const at = cookieValue(other.startSession('operator').setCookies[0], ACCESS_COOKIE);
    expect(gateway.authenticate({ cookie: `${ACCESS_COOKIE}=${at}` }).status).toBe('unauthenticated');
  });
});

describe('DashboardAuthGateway — transparent refresh rotation', () => {
  it('rotates access+refresh when the access token has expired but refresh is valid', () => {
    const { gateway, audit, advance } = makeGateway();
    const { setCookies } = gateway.startSession('operator');
    const refresh = cookieValue(setCookies[1], REFRESH_COOKIE);
    const firstAccess = cookieValue(setCookies[0], ACCESS_COOKIE);

    advance(31 * 60);
    const outcome = gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${refresh}` });
    expect(outcome.status).toBe('allow');
    if (outcome.status !== 'allow') throw new Error('expected allow');
    const rotatedAccess = cookieValue(outcome.setCookies![0], ACCESS_COOKIE);
    const rotatedRefresh = cookieValue(outcome.setCookies![1], REFRESH_COOKIE);
    expect(rotatedAccess).not.toBe(firstAccess);
    expect(rotatedRefresh).not.toBe(refresh);
    expect(audit.some((a) => a.action === 'dashboard_session_refresh' && a.status === 'succeeded')).toBe(true);
  });

  it('is unauthenticated once the refresh token itself has expired', () => {
    const { gateway, setClock } = makeGateway();
    const { setCookies } = gateway.startSession('operator');
    const refresh = cookieValue(setCookies[1], REFRESH_COOKIE);
    setClock(1_800_000_000 + 13 * 60 * 60);
    expect(gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${refresh}` }).status).toBe('unauthenticated');
  });

  it('rotation preserves the absolute cap — the refresh chain cannot outlive REFRESH_TTL from login', () => {
    const { gateway, advance } = makeGateway();
    const login = gateway.startSession('operator');
    const refresh0 = cookieValue(login.setCookies[1], REFRESH_COOKIE);

    advance(11 * 60 * 60 + 55 * 60);
    const rotated = gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${refresh0}` });
    expect(rotated.status).toBe('allow');
    if (rotated.status !== 'allow') throw new Error('expected allow');
    const refresh1 = cookieValue(rotated.setCookies![1], REFRESH_COOKIE);
    expect(refresh1).not.toBe(refresh0);

    advance(10 * 60);
    expect(gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${refresh1}` }).status).toBe('unauthenticated');
  });
});

describe('DashboardAuthGateway — recent passkey assertion', () => {
  it('counts only the login time, not refresh rotation, as recent', () => {
    const { gateway, advance } = makeGateway();
    const { setCookies } = gateway.startSession('operator');
    const rt = cookieValue(setCookies[1], REFRESH_COOKIE);
    expect(gateway.hasRecentAuth({ cookie: `${REFRESH_COOKIE}=${rt}` })).toBe(true);

    advance(ACCESS_TTL_SECONDS + 1);
    const outcome = gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${rt}` });
    expect(outcome.status).toBe('allow');
    const rotated = outcome.status === 'allow' ? (outcome.setCookies ?? []) : [];
    const cookie = rotated.map((c) => c.split(';')[0]).join('; ');
    expect(gateway.authenticate({ cookie }).status).toBe('allow');
    expect(gateway.hasRecentAuth({ cookie })).toBe(false);
  });

  it('expires after the recent window even while the access token is valid', () => {
    const { gateway, advance } = makeGateway();
    const cookie = gateway
      .startSession('operator')
      .setCookies.map((c) => c.split(';')[0])
      .join('; ');
    advance(RECENT_AUTH_MAX_AGE_SECONDS);
    expect(gateway.hasRecentAuth({ cookie })).toBe(true);
    advance(1);
    expect(gateway.hasRecentAuth({ cookie })).toBe(false);
  });

  it('keeps a token issued before the auth claim stale across rotation', () => {
    const { gateway } = makeGateway();
    const now = 1_800_000_000;
    const legacy = issueSessionToken(SECRET, {
      sub: 'operator',
      provider: 'passkey',
      typ: 'rt',
      iat: now,
      exp: now + 3600,
      cap: now + 3600,
    });
    expect(gateway.hasRecentAuth({ cookie: `${REFRESH_COOKIE}=${legacy}` })).toBe(false);
    const outcome = gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${legacy}` });
    const cookie = (outcome.status === 'allow' ? (outcome.setCookies ?? []) : [])
      .map((c) => c.split(';')[0])
      .join('; ');
    expect(gateway.hasRecentAuth({ cookie })).toBe(false);
  });

  it('records the client address on session audits', () => {
    const { gateway, audit } = makeGateway();
    gateway.startSession('operator', '203.0.113.9');
    expect(audit.at(-1)).toMatchObject({
      action: 'dashboard_login',
      metadata: { clientIp: '203.0.113.9', provider: 'passkey' },
    });
    gateway.startSession('operator');
    expect(audit.at(-1)?.metadata).toEqual({ provider: 'passkey' });
  });
});

describe('dashboard auth secret', () => {
  it('generates an ephemeral secret when none is configured', () => {
    const gateway = createDashboardAuthGateway({ authSecret: '', isConfigured: () => true });
    expect(gateway.secretEphemeral).toBe(true);
  });

  it('accepts a hex secret of >= 32 bytes and rejects a short one', () => {
    expect(decodeDashboardAuthSecret(crypto.randomBytes(32).toString('hex'))?.length).toBe(32);
    expect(decodeDashboardAuthSecret(crypto.randomBytes(16).toString('hex'))).toBeNull();
    const gateway = createDashboardAuthGateway({
      authSecret: crypto.randomBytes(32).toString('hex'),
      isConfigured: () => true,
    });
    expect(gateway.secretEphemeral).toBe(false);
  });
});

describe('DashboardAuthGateway — sign-in providers', () => {
  it.each(['passkey', 'totp', 'recovery'] as const)(
    'records %s, keeps it across refresh and does not refresh the recent-auth time',
    (provider) => {
      const { gateway, advance } = makeGateway();
      const { setCookies } = gateway.startSession('operator', null, provider);
      const access = cookieValue(setCookies[0], ACCESS_COOKIE);
      const refresh = cookieValue(setCookies[1], REFRESH_COOKIE);
      expect(gateway.sessionInfo({ cookie: `${ACCESS_COOKIE}=${access}` }).provider).toBe(provider);
      expect(gateway.hasRecentAuth({ cookie: `${ACCESS_COOKIE}=${access}` })).toBe(true);

      advance(31 * 60);
      const outcome = gateway.authenticate({ cookie: `${REFRESH_COOKIE}=${refresh}` });
      if (outcome.status !== 'allow') throw new Error('expected allow');
      expect(outcome.principal.provider).toBe(provider);
      const rotated = cookieValue(outcome.setCookies![0], ACCESS_COOKIE);
      expect(gateway.sessionInfo({ cookie: `${ACCESS_COOKIE}=${rotated}` }).provider).toBe(provider);
      expect(gateway.hasRecentAuth({ cookie: `${ACCESS_COOKIE}=${rotated}` })).toBe(false);
    },
  );

  it('refuses a correctly signed token whose provider is not a sign-in method', () => {
    const { gateway } = makeGateway();
    const now = 1_800_000_000;
    for (const provider of ['local', 'password', 'work-rpc']) {
      const forged = issueSessionToken(SECRET, {
        sub: 'operator',
        provider,
        typ: 'at',
        iat: now,
        exp: now + 60,
        auth: now,
      });
      const cookie = `${ACCESS_COOKIE}=${forged}`;
      expect(gateway.authenticate({ cookie }).status).toBe('unauthenticated');
      expect(gateway.sessionInfo({ cookie }).authenticated).toBe(false);
      expect(gateway.hasRecentAuth({ cookie })).toBe(false);
    }
  });

  it('reports configured methods without any credential data', () => {
    const { gateway } = makeGateway({ methods: () => ({ passkey: false, totp: true, recovery: true }) });
    expect(gateway.sessionInfo({})).toEqual({
      configured: true,
      authenticated: false,
      methods: { passkey: false, totp: true, recovery: true },
    });
  });
});
