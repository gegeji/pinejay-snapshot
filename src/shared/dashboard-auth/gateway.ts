import crypto from 'crypto';

import { log } from '../log.js';
import { recordAuditEvent, type RecordAuditEventInput } from '../db/audit-events.js';
import { issueSessionToken, verifySessionToken, type SessionTokenPayload } from './session-token.js';
import { clearSessionCookie, parseCookies, serializeSessionCookie } from './cookies.js';

export const ACCESS_TTL_SECONDS = 30 * 60;
export const REFRESH_TTL_SECONDS = 12 * 60 * 60;
export const RECENT_AUTH_MAX_AGE_SECONDS = 5 * 60;

export const ACCESS_COOKIE = 'nanoclaw_dashboard_at';
export const REFRESH_COOKIE = 'nanoclaw_dashboard_rt';

export const SESSION_PROVIDERS = ['passkey', 'totp', 'recovery'] as const;
export type SessionProvider = (typeof SESSION_PROVIDERS)[number];
const TARGET_KIND = 'dashboard_session';

export function isSessionProvider(value: unknown): value is SessionProvider {
  return typeof value === 'string' && (SESSION_PROVIDERS as readonly string[]).includes(value);
}

export interface DashboardPrincipal {
  username: string;
  provider: SessionProvider;
  expiresAt?: number;
}

export type AuthOutcome =
  | { status: 'allow'; principal: DashboardPrincipal; setCookies?: string[] }
  | { status: 'unauthenticated' }
  | { status: 'not-configured' };

export interface SignInMethods {
  passkey: boolean;
  totp: boolean;
  recovery: boolean;
}

export interface SessionInfo {
  configured: boolean;
  authenticated: boolean;
  username?: string;
  provider?: string;
  expiresAt?: number;
  methods?: SignInMethods;
}

export interface LoginResult {
  setCookies: string[];
  expiresAt: number;
}

export interface RequestAuthHeaders {
  cookie?: string;
  clientIp?: string | null;
}

export interface DashboardAuthGatewayConfig {
  secret: Buffer;
  isConfigured: () => boolean;
  methods?: () => SignInMethods;
  secretEphemeral?: boolean;
  now?: () => number;
  recordAudit?: (input: RecordAuditEventInput) => void;
}

export class DashboardAuthGateway {
  readonly secretEphemeral: boolean;

  private readonly secret: Buffer;
  private readonly isConfigured: () => boolean;
  private readonly methods: () => SignInMethods;
  private readonly now: () => number;
  private readonly audit: (input: RecordAuditEventInput) => void;

  constructor(config: DashboardAuthGatewayConfig) {
    this.secret = config.secret;
    this.isConfigured = config.isConfigured;
    this.methods = config.methods ?? (() => ({ passkey: this.isConfigured(), totp: false, recovery: false }));
    this.secretEphemeral = config.secretEphemeral ?? false;
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.audit = config.recordAudit ?? recordAuditEvent;
  }

  get configured(): boolean {
    return this.isConfigured();
  }

  private writeAudit(
    action: string,
    status: RecordAuditEventInput['status'],
    actorId: string,
    clientIp?: string | null,
    provider?: SessionProvider,
  ): void {
    const metadata: Record<string, unknown> = {};
    if (clientIp) metadata.clientIp = clientIp;
    if (provider) metadata.provider = provider;
    this.audit({
      actorKind: 'user',
      actorId,
      action,
      status,
      targetKind: TARGET_KIND,
      metadata: Object.keys(metadata).length ? metadata : undefined,
      redactionLevel: 'secret-redacted',
    });
  }

  private issueSession(
    username: string,
    provider: SessionProvider,
    refreshCap?: number,
    authTime?: number,
  ): LoginResult {
    const nowSeconds = this.now();
    const auth = authTime ?? nowSeconds;
    const cap = refreshCap ?? nowSeconds + REFRESH_TTL_SECONDS;
    const refreshExp = Math.min(nowSeconds + REFRESH_TTL_SECONDS, cap);
    const access = issueSessionToken(this.secret, {
      sub: username,
      provider,
      typ: 'at',
      iat: nowSeconds,
      exp: nowSeconds + ACCESS_TTL_SECONDS,
      auth,
    });
    const refresh = issueSessionToken(this.secret, {
      sub: username,
      provider,
      typ: 'rt',
      iat: nowSeconds,
      exp: refreshExp,
      cap,
      auth,
    });
    return {
      setCookies: [
        serializeSessionCookie(ACCESS_COOKIE, access, ACCESS_TTL_SECONDS),
        serializeSessionCookie(REFRESH_COOKIE, refresh, Math.max(0, refreshExp - nowSeconds)),
      ],
      expiresAt: nowSeconds + ACCESS_TTL_SECONDS,
    };
  }

  startSession(username: string, clientIp?: string | null, provider: SessionProvider = 'passkey'): LoginResult {
    const result = this.issueSession(username, provider);
    this.writeAudit('dashboard_login', 'succeeded', username, clientIp, provider);
    return result;
  }

  logout(headers: RequestAuthHeaders): { setCookies: string[] } {
    const cookies = parseCookies(headers.cookie);
    const payload = this.verifyAccessCookie(cookies, this.now());
    this.writeAudit('dashboard_logout', 'succeeded', payload?.sub ?? '(unknown)', headers.clientIp);
    return { setCookies: [clearSessionCookie(ACCESS_COOKIE), clearSessionCookie(REFRESH_COOKIE)] };
  }

  sessionInfo(headers: RequestAuthHeaders): SessionInfo {
    if (!this.configured) return { configured: false, authenticated: false };
    const methods = this.methods();
    const cookies = parseCookies(headers.cookie);
    const nowSeconds = this.now();
    const at = this.verifyAccessCookie(cookies, nowSeconds);
    if (at) {
      return {
        configured: true,
        authenticated: true,
        username: at.sub,
        provider: at.provider,
        expiresAt: at.exp,
        methods,
      };
    }
    const rt = this.verifyRefreshCookie(cookies, nowSeconds);
    if (rt) {
      return { configured: true, authenticated: true, username: rt.sub, provider: rt.provider, methods };
    }
    return { configured: true, authenticated: false, methods };
  }

  hasRecentAuth(headers: RequestAuthHeaders): boolean {
    if (!this.configured) return false;
    const cookies = parseCookies(headers.cookie);
    const nowSeconds = this.now();
    const payload = this.verifyAccessCookie(cookies, nowSeconds) ?? this.verifyRefreshCookie(cookies, nowSeconds);
    return typeof payload?.auth === 'number' && nowSeconds - payload.auth <= RECENT_AUTH_MAX_AGE_SECONDS;
  }

  private verifyAccessCookie(
    cookies: Record<string, string>,
    nowSeconds: number,
  ): (SessionTokenPayload & { provider: SessionProvider }) | null {
    return this.verifyCookie(cookies[ACCESS_COOKIE], 'at', nowSeconds);
  }

  private verifyRefreshCookie(
    cookies: Record<string, string>,
    nowSeconds: number,
  ): (SessionTokenPayload & { provider: SessionProvider }) | null {
    return this.verifyCookie(cookies[REFRESH_COOKIE], 'rt', nowSeconds);
  }

  private verifyCookie(
    token: string | undefined,
    type: 'at' | 'rt',
    nowSeconds: number,
  ): (SessionTokenPayload & { provider: SessionProvider }) | null {
    const payload = token ? verifySessionToken(this.secret, token, type, nowSeconds) : null;
    return payload && isSessionProvider(payload.provider)
      ? (payload as SessionTokenPayload & { provider: SessionProvider })
      : null;
  }

  authenticate(headers: RequestAuthHeaders): AuthOutcome {
    if (!this.configured) return { status: 'not-configured' };

    const cookies = parseCookies(headers.cookie);
    const nowSeconds = this.now();
    const at = this.verifyAccessCookie(cookies, nowSeconds);
    if (at) {
      return { status: 'allow', principal: { username: at.sub, provider: at.provider, expiresAt: at.exp } };
    }

    const rt = this.verifyRefreshCookie(cookies, nowSeconds);
    if (rt) {
      const rotated = this.issueSession(rt.sub, rt.provider, rt.cap, rt.auth ?? 0);
      this.writeAudit('dashboard_session_refresh', 'succeeded', rt.sub, headers.clientIp);
      return {
        status: 'allow',
        principal: { username: rt.sub, provider: rt.provider, expiresAt: rotated.expiresAt },
        setCookies: rotated.setCookies,
      };
    }

    return { status: 'unauthenticated' };
  }
}

export function decodeDashboardAuthSecret(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const buf =
    /^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0
      ? Buffer.from(trimmed, 'hex')
      : Buffer.from(trimmed, 'base64');
  return buf.length >= 32 ? buf : null;
}

export function createDashboardAuthGateway(config: {
  authSecret: string;
  isConfigured: () => boolean;
  methods?: () => SignInMethods;
}): DashboardAuthGateway {
  let secret = decodeDashboardAuthSecret(config.authSecret);
  let secretEphemeral = false;
  if (!secret) {
    secret = crypto.randomBytes(32);
    secretEphemeral = true;
    log.warn(
      config.authSecret.trim()
        ? 'NANOCLAW_DASHBOARD_AUTH_SECRET is set but < 32 bytes; using a per-process key, so sessions end on restart'
        : 'dashboard-auth: no NANOCLAW_DASHBOARD_AUTH_SECRET; sessions use a per-process key and end on restart',
    );
  }
  return new DashboardAuthGateway({
    secret,
    secretEphemeral,
    isConfigured: config.isConfigured,
    methods: config.methods,
  });
}
