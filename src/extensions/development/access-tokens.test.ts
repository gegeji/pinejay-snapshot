import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accessTokenFile,
  createAccessTokenVerifier,
  issueAccessToken,
  listAccessTokens,
  revokeAccessToken,
} from './access-tokens.js';

describe('work authority access tokens', () => {
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'access-tokens-'));
    file = accessTokenFile(path.join(directory, 'development.sqlite'));
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  it('stores only a digest, with owner-only permissions', () => {
    const { token, record } = issueAccessToken(file, 'mac');
    expect(token).toMatch(/^nwa_[A-Za-z0-9_-]{43}$/);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain(token);
    expect(raw).toContain(record.id);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(listAccessTokens(file)).toEqual([record]);
    expect(Object.keys(listAccessTokens(file)[0])).not.toContain('sha256');
  });

  it('accepts an issued token and rejects wrong, malformed and missing ones', () => {
    const verify = createAccessTokenVerifier(file);
    expect(verify(undefined)).toBeNull();
    const { token, record } = issueAccessToken(file, 'mac');
    expect(verify(token)).toEqual({ id: record.id });
    expect(verify(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBeNull();
    expect(verify('nwa_short')).toBeNull();
    expect(verify('')).toBeNull();
  });

  it('stops accepting a token on the next request after revocation', () => {
    const verify = createAccessTokenVerifier(file);
    const first = issueAccessToken(file, 'mac');
    const second = issueAccessToken(file, 'spare');
    expect(verify(first.token)).toEqual({ id: first.record.id });
    const revoked = revokeAccessToken(file, first.record.id);
    expect(revoked.revokedAt).not.toBeNull();
    expect(verify(first.token)).toBeNull();
    expect(verify(second.token)).toEqual({ id: second.record.id });
    expect(() => revokeAccessToken(file, 'missing')).toThrow('Unknown access token');
  });

  it('treats a missing file as no valid token', () => {
    expect(createAccessTokenVerifier(file)(issueAccessToken(`${file}.other`, 'x').token)).toBeNull();
    expect(listAccessTokens(file)).toEqual([]);
  });
});
