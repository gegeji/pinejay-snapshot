import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACCESS_TOKEN_REFRESH_MARGIN_MS,
  CODEX_LOGIN_REFRESH_INTERVAL_MS,
  CODEX_OAUTH_CLIENT_ID,
  CodexLoginUnavailable,
  CodexOauthTokens,
  type CodexTokenFetch,
} from './codex-oauth-tokens.js';
import { log } from '../log.js';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const TOKEN_URL = 'http://auth.test/oauth/token';

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

function accessToken(name: string, expiresInMs: number): string {
  return jwt({ sub: name, exp: Math.floor((NOW + expiresInMs) / 1000) });
}

let dir: string;
let authFile: string;

function writeLogin(tokens: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(
    authFile,
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: { id_token: 'id-old', account_id: 'acct-1', ...tokens },
      last_refresh: new Date(NOW - 60_000).toISOString(),
      ...extra,
    }),
  );
}

function stored(): any {
  return JSON.parse(fs.readFileSync(authFile, 'utf8'));
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function manager(fetchImpl: CodexTokenFetch, now = () => NOW): CodexOauthTokens {
  return new CodexOauthTokens({ authFile, tokenUrl: TOKEN_URL, fetchImpl, now });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-oauth-tokens-'));
  authFile = path.join(dir, 'auth.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Codex OAuth token manager', () => {
  it('serves the stored token without refreshing while it is far from expiry', async () => {
    const fresh = accessToken('fresh', ACCESS_TOKEN_REFRESH_MARGIN_MS * 3);
    writeLogin({ access_token: fresh, refresh_token: 'rt-1' });
    const fetchImpl = vi.fn<CodexTokenFetch>();
    await expect(manager(fetchImpl).access()).resolves.toEqual({ accessToken: fresh, accountId: 'acct-1' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('takes the account id from the id token when the store has none', async () => {
    const fresh = accessToken('fresh', ACCESS_TOKEN_REFRESH_MARGIN_MS * 3);
    writeLogin({
      access_token: fresh,
      refresh_token: 'rt-1',
      account_id: undefined,
      id_token: jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-claim' } }),
    });
    await expect(manager(vi.fn()).access()).resolves.toEqual({ accessToken: fresh, accountId: 'acct-claim' });
  });

  it('refreshes a token close to expiry the way Codex does and writes back only the returned fields', async () => {
    writeLogin(
      { access_token: accessToken('old', ACCESS_TOKEN_REFRESH_MARGIN_MS / 2), refresh_token: 'rt-1' },
      { custom_field: { kept: true } },
    );
    const renewed = accessToken('new', 3_600_000);
    const fetchImpl = vi.fn<CodexTokenFetch>(async () =>
      jsonResponse(200, { access_token: renewed, refresh_token: 'rt-2' }),
    );

    await expect(manager(fetchImpl).access()).resolves.toEqual({ accessToken: renewed, accountId: 'acct-1' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(init.body!)).toEqual({
      grant_type: 'refresh_token',
      client_id: CODEX_OAUTH_CLIENT_ID,
      refresh_token: 'rt-1',
    });
    expect(stored()).toEqual({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      custom_field: { kept: true },
      tokens: { id_token: 'id-old', account_id: 'acct-1', access_token: renewed, refresh_token: 'rt-2' },
      last_refresh: new Date(NOW).toISOString(),
    });
    expect(fs.statSync(authFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['auth.json']);
  });

  it('refreshes once for concurrent callers and not again once the rotated token is on disk', async () => {
    writeLogin({ access_token: accessToken('old', 1000), refresh_token: 'rt-1' });
    const renewed = accessToken('new', 3_600_000);
    let answer!: (response: Response) => void;
    const fetchImpl = vi.fn<CodexTokenFetch>(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    const tokens = manager(fetchImpl);

    const callers = Promise.all(Array.from({ length: 5 }, () => tokens.access()));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    answer(jsonResponse(200, { access_token: renewed, refresh_token: 'rt-2' }));
    const results = await callers;

    expect(results.map((result) => result.accessToken)).toEqual(Array(5).fill(renewed));
    await tokens.access();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps a login written during the refresh instead of overwriting it with the refreshed tokens', async () => {
    writeLogin({ access_token: accessToken('old', 1000), refresh_token: 'rt-1' });
    const operatorLogin = accessToken('operator', 3_600_000);
    const fetchImpl = vi.fn<CodexTokenFetch>(async () => {
      writeLogin({ access_token: operatorLogin, refresh_token: 'rt-operator' });
      return jsonResponse(200, { access_token: accessToken('ours', 3_600_000), refresh_token: 'rt-2' });
    });

    await expect(manager(fetchImpl).access()).resolves.toEqual({ accessToken: operatorLogin, accountId: 'acct-1' });
    expect(stored().tokens.refresh_token).toBe('rt-operator');
  });

  it('refreshes a login whose last refresh is older than the Codex refresh interval', async () => {
    writeLogin(
      { access_token: accessToken('old', 3_600_000 * 24), refresh_token: 'rt-1' },
      { last_refresh: new Date(NOW - CODEX_LOGIN_REFRESH_INTERVAL_MS).toISOString() },
    );
    const fetchImpl = vi.fn<CodexTokenFetch>(async () => jsonResponse(200, { access_token: accessToken('new', 1e7) }));
    await manager(fetchImpl).access();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(stored().tokens.refresh_token).toBe('rt-1');
  });

  it('refreshes after the upstream rejected the current access token', async () => {
    const current = accessToken('current', 3_600_000);
    writeLogin({ access_token: current, refresh_token: 'rt-1' });
    const fetchImpl = vi.fn<CodexTokenFetch>(async () => jsonResponse(200, { access_token: accessToken('new', 1e7) }));
    const tokens = manager(fetchImpl);
    await tokens.access();
    expect(fetchImpl).not.toHaveBeenCalled();
    tokens.reportRejected(current);
    await tokens.access();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stops retrying a refresh token the server rejected for good, keeps the old token, and logs no secret', async () => {
    const old = accessToken('old', ACCESS_TOKEN_REFRESH_MARGIN_MS / 2);
    writeLogin({ access_token: old, refresh_token: 'rt-secret-1' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const fetchImpl = vi.fn<CodexTokenFetch>(async () =>
      jsonResponse(400, { error: { code: 'refresh_token_reused', message: 'reused' } }),
    );
    const tokens = manager(fetchImpl);

    await expect(tokens.access()).resolves.toEqual({ accessToken: old, accountId: 'acct-1' });
    await expect(tokens.access()).resolves.toEqual({ accessToken: old, accountId: 'acct-1' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Codex OAuth token refresh failed',
      expect.objectContaining({ status: 400, code: 'refresh_token_reused', permanent: true }),
    );
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of ['rt-secret-1', old, 'id-old']) expect(logged).not.toContain(secret);
    expect(stored().tokens.refresh_token).toBe('rt-secret-1');

    writeLogin({ access_token: old, refresh_token: 'rt-relogin' });
    await tokens.access();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('waits before retrying after a transient failure and fails once the old token has expired', async () => {
    let now = NOW;
    writeLogin({ access_token: accessToken('old', 60_000), refresh_token: 'rt-1' });
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const fetchImpl = vi.fn<CodexTokenFetch>(async () => jsonResponse(502, { error: 'bad_gateway' }));
    const tokens = manager(fetchImpl, () => now);

    await expect(tokens.access()).resolves.toMatchObject({ accountId: 'acct-1' });
    await tokens.access();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 120_000;
    await expect(tokens.access()).rejects.toBeInstanceOf(CodexLoginUnavailable);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects a refresh answer without an access token and leaves the store untouched', async () => {
    writeLogin({ access_token: accessToken('old', 1000), refresh_token: 'rt-1' });
    vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const before = fs.readFileSync(authFile, 'utf8');
    await manager(async () => jsonResponse(200, { refresh_token: 'rt-2' })).access();
    expect(fs.readFileSync(authFile, 'utf8')).toBe(before);
  });

  it.each([
    ['no store file', null, /no auth.json/],
    ['an API key', JSON.stringify({ OPENAI_API_KEY: 'sk-test' }), /holds an API key/],
    ['no tokens', JSON.stringify({ auth_mode: 'chatgpt', tokens: null }), /no ChatGPT tokens/],
    ['broken JSON', '{"auth_mode": "chat', /not readable JSON/],
  ])('reports %s as an unavailable login', async (_label, content, message) => {
    if (content !== null) fs.writeFileSync(authFile, content);
    const fetchImpl = vi.fn<CodexTokenFetch>();
    const failure = manager(fetchImpl).access();
    await expect(failure).rejects.toBeInstanceOf(CodexLoginUnavailable);
    await expect(failure).rejects.toThrow(message);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
