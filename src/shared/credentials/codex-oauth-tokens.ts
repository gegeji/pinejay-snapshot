import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { aiEgressFetch, type AiEgressFetchInit } from './ai-egress.js';
import { log } from '../log.js';

export const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 10 * 60_000;
export const CODEX_LOGIN_REFRESH_INTERVAL_MS = 8 * 24 * 60 * 60_000;
export const REFRESH_RETRY_AFTER_FAILURE_MS = 60_000;
export const REFRESH_TIMEOUT_MS = 30_000;

const PERMANENT_REFRESH_ERRORS = new Set([
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
  'invalid_grant',
]);

export class CodexLoginUnavailable extends Error {}

export interface CodexOauthAccess {
  accessToken: string;
  accountId: string | null;
}

interface StoredLogin {
  document: Record<string, unknown>;
  tokens: Record<string, unknown>;
  accessToken: string;
  refreshToken: string;
  accountId: string | null;
  lastRefreshMs: number | null;
}

interface RefreshedTokens {
  access_token: string;
  id_token?: string;
  refresh_token?: string;
}

class RefreshFailure extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string | null,
    readonly permanent: boolean,
  ) {
    super(`ChatGPT token refresh failed${status ? ` (HTTP ${status}${code ? `, ${code}` : ''})` : ''}`);
  }
}

export type CodexTokenFetch = (url: string, init: AiEgressFetchInit) => Promise<Response>;

export interface CodexOauthTokensOptions {
  authFile: string;
  tokenUrl?: string;
  egressProxy?: () => string | undefined;
  fetchImpl?: CodexTokenFetch;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function jwtClaims(token: string): Record<string, unknown> | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return isRecord(claims) ? claims : null;
  } catch {
    return null;
  }
}

function jwtExpiryMs(token: string): number | null {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
}

function accountIdFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null;
  const auth = jwtClaims(idToken)?.['https://api.openai.com/auth'];
  return isRecord(auth) ? nonEmptyString(auth.chatgpt_account_id) : null;
}

function parseLogin(text: string): StoredLogin {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new CodexLoginUnavailable('the Codex OAuth store is not readable JSON');
  }
  if (!isRecord(document)) throw new CodexLoginUnavailable('the Codex OAuth store is not readable JSON');
  if (nonEmptyString(document.OPENAI_API_KEY))
    throw new CodexLoginUnavailable('the Codex OAuth store holds an API key');
  const tokens = document.tokens;
  const accessToken = isRecord(tokens) ? nonEmptyString(tokens.access_token) : null;
  const refreshToken = isRecord(tokens) ? nonEmptyString(tokens.refresh_token) : null;
  if (!isRecord(tokens) || !accessToken || !refreshToken) {
    throw new CodexLoginUnavailable('the Codex OAuth store holds no ChatGPT tokens');
  }
  const lastRefreshMs = typeof document.last_refresh === 'string' ? Date.parse(document.last_refresh) : NaN;
  return {
    document,
    tokens,
    accessToken,
    refreshToken,
    accountId: nonEmptyString(tokens.account_id) ?? accountIdFromIdToken(tokens.id_token),
    lastRefreshMs: Number.isFinite(lastRefreshMs) ? lastRefreshMs : null,
  };
}

function toAccess(login: StoredLogin): CodexOauthAccess {
  return { accessToken: login.accessToken, accountId: login.accountId };
}

function refreshErrorCode(body: unknown): string | null {
  if (!isRecord(body)) return null;
  if (typeof body.error === 'string') return body.error;
  if (isRecord(body.error) && typeof body.error.code === 'string') return body.error.code;
  return typeof body.code === 'string' ? body.code : null;
}

function parseRefreshedTokens(body: unknown): RefreshedTokens {
  if (!isRecord(body)) throw new RefreshFailure(null, 'malformed_response', false);
  const accessToken = nonEmptyString(body.access_token);
  if (!accessToken) throw new RefreshFailure(null, 'missing_access_token', false);
  const refreshed: RefreshedTokens = { access_token: accessToken };
  for (const key of ['id_token', 'refresh_token'] as const) {
    if (body[key] === undefined || body[key] === null) continue;
    const value = nonEmptyString(body[key]);
    if (!value) throw new RefreshFailure(null, 'malformed_response', false);
    refreshed[key] = value;
  }
  return refreshed;
}

function writeFileAtomically(file: string, content: string): void {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(temporary, file);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

export class CodexOauthTokens {
  private readonly tokenUrl: string;
  private readonly now: () => number;
  private readonly fetchImpl: CodexTokenFetch;
  private inflight: Promise<CodexOauthAccess> | null = null;
  private retryAfterMs = 0;
  private deadRefreshToken: string | null = null;
  private rejectedAccessToken: string | null = null;

  constructor(private readonly options: CodexOauthTokensOptions) {
    this.tokenUrl = options.tokenUrl ?? CODEX_OAUTH_TOKEN_URL;
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => aiEgressFetch(url, init, options.egressProxy?.()));
  }

  async access(): Promise<CodexOauthAccess> {
    const login = this.read();
    if (!this.needsRefresh(login)) return toAccess(login);
    this.inflight ??= this.refresh(login).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  reportRejected(accessToken: string): void {
    this.rejectedAccessToken = accessToken;
  }

  private read(): StoredLogin {
    let text: string;
    try {
      text = fs.readFileSync(this.options.authFile, 'utf8');
    } catch {
      throw new CodexLoginUnavailable('the Codex OAuth store has no auth.json');
    }
    return parseLogin(text);
  }

  private needsRefresh(login: StoredLogin): boolean {
    const now = this.now();
    if (login.accessToken === this.rejectedAccessToken) return true;
    const expiresAt = jwtExpiryMs(login.accessToken);
    if (expiresAt === null || expiresAt - now <= ACCESS_TOKEN_REFRESH_MARGIN_MS) return true;
    return login.lastRefreshMs === null || now - login.lastRefreshMs >= CODEX_LOGIN_REFRESH_INTERVAL_MS;
  }

  private async refresh(seen: StoredLogin): Promise<CodexOauthAccess> {
    const current = this.read();
    if (current.refreshToken !== seen.refreshToken) return toAccess(current);
    if (current.refreshToken === this.deadRefreshToken || this.now() < this.retryAfterMs) {
      return this.fallback(current);
    }
    try {
      const refreshed = await this.requestRefresh(current.refreshToken);
      return toAccess(this.writeBack(current.refreshToken, refreshed));
    } catch (err) {
      const failure = err instanceof RefreshFailure ? err : null;
      if (failure?.permanent) this.deadRefreshToken = current.refreshToken;
      else this.retryAfterMs = this.now() + REFRESH_RETRY_AFTER_FAILURE_MS;
      log.warn('Codex OAuth token refresh failed', {
        authFile: this.options.authFile,
        status: failure?.status ?? null,
        code: failure?.code ?? null,
        permanent: failure?.permanent ?? false,
        error: failure ? undefined : err instanceof Error ? err.message : String(err),
        fix: failure?.permanent
          ? `CODEX_HOME=${path.dirname(this.options.authFile)} codex login --device-auth`
          : undefined,
      });
      return this.fallback(current);
    }
  }

  private fallback(login: StoredLogin): CodexOauthAccess {
    const expiresAt = jwtExpiryMs(login.accessToken);
    if (expiresAt !== null && expiresAt > this.now()) return toAccess(login);
    throw new CodexLoginUnavailable('the ChatGPT access token expired and could not be refreshed');
  }

  private async requestRefresh(refreshToken: string): Promise<RefreshedTokens> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RefreshFailure(null, 'timeout', false)), REFRESH_TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([
        this.fetchImpl(this.tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            client_id: CODEX_OAUTH_CLIENT_ID,
            refresh_token: refreshToken,
          }),
        }),
        timeout,
      ]);
      const text = await Promise.race([response.text(), timeout]);
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (!response.ok) {
        const code = refreshErrorCode(body);
        const permanent = response.status === 401 || (code !== null && PERMANENT_REFRESH_ERRORS.has(code));
        throw new RefreshFailure(response.status, code, permanent);
      }
      return parseRefreshedTokens(body);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private writeBack(usedRefreshToken: string, refreshed: RefreshedTokens): StoredLogin {
    const latest = this.read();
    if (latest.refreshToken !== usedRefreshToken) return latest;
    const tokens: Record<string, unknown> = { ...latest.tokens, ...refreshed };
    if (!nonEmptyString(tokens.account_id)) {
      const accountId = accountIdFromIdToken(tokens.id_token);
      if (accountId) tokens.account_id = accountId;
    }
    const document = { ...latest.document, tokens, last_refresh: new Date(this.now()).toISOString() };
    writeFileAtomically(this.options.authFile, `${JSON.stringify(document, null, 2)}\n`);
    log.info('Codex OAuth token refreshed', { authFile: this.options.authFile });
    return parseLogin(JSON.stringify(document));
  }
}
