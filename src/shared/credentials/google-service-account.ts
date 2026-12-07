import crypto from 'node:crypto';
import fs from 'node:fs';

export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const REFRESH_MARGIN_MS = 5 * 60_000;
const ASSERTION_LIFETIME_SEC = 3600;

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export type AuthFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<Response>;

export function readServiceAccount(file: string): ServiceAccount {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`cannot read the Google service account file ${file}`, { cause: err });
  }
  const field = (name: string): string => {
    const value = parsed[name];
    if (typeof value !== 'string' || !value) throw new Error(`Google service account file lacks ${name}`);
    return value;
  };
  return {
    projectId: field('project_id'),
    clientEmail: field('client_email'),
    privateKey: field('private_key'),
    tokenUri: typeof parsed.token_uri === 'string' && parsed.token_uri ? parsed.token_uri : DEFAULT_TOKEN_URI,
  };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export function signServiceAccountJwt(account: ServiceAccount, nowSec: number): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({
      iss: account.clientEmail,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: account.tokenUri,
      iat: nowSec,
      exp: nowSec + ASSERTION_LIFETIME_SEC,
    }),
  );
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(account.privateKey).toString('base64url')}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

export class GoogleTokenSource {
  private readonly cache = new Map<string, CachedToken>();
  private readonly pending = new Map<string, Promise<CachedToken>>();

  constructor(
    private readonly fetchFn: AuthFetch,
    private readonly now: () => number = Date.now,
  ) {}

  async accessToken(account: ServiceAccount): Promise<string> {
    const key = `${account.clientEmail}\n${account.tokenUri}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt - REFRESH_MARGIN_MS > this.now()) return cached.token;
    let request = this.pending.get(key);
    if (!request) {
      request = this.exchange(account).finally(() => this.pending.delete(key));
      this.pending.set(key, request);
    }
    const fresh = await request;
    this.cache.set(key, fresh);
    return fresh.token;
  }

  private async exchange(account: ServiceAccount): Promise<CachedToken> {
    const issuedAt = this.now();
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signServiceAccountJwt(account, Math.floor(issuedAt / 1000)),
    }).toString();
    const res = await this.fetchFn(account.tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Google token exchange returned HTTP ${res.status}: ${text.slice(0, 300)}`);
    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch (err) {
      throw new Error('Google token exchange returned non-JSON', { cause: err });
    }
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
      throw new Error('Google token exchange returned no access_token');
    }
    const lifetimeSec = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3600;
    return { token: parsed.access_token, expiresAt: issuedAt + lifetimeSec * 1000 };
  }
}
