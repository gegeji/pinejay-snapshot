import crypto from 'crypto';
import { describe, expect, it } from 'vitest';

import { issueSessionToken, verifySessionToken } from './session-token.js';

const SECRET = crypto.randomBytes(32);
const NOW = 1_800_000_000;

describe('session-token', () => {
  it('round-trips a valid access token', () => {
    const token = issueSessionToken(SECRET, { sub: 'op', provider: 'password', typ: 'at', iat: NOW, exp: NOW + 1000 });
    const payload = verifySessionToken(SECRET, token, 'at', NOW);
    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe('op');
    expect(payload?.provider).toBe('password');
  });

  it('rejects a token verified under the wrong secret (tampered/foreign signature)', () => {
    const token = issueSessionToken(SECRET, { sub: 'op', provider: 'password', typ: 'at', iat: NOW, exp: NOW + 1000 });
    expect(verifySessionToken(crypto.randomBytes(32), token, 'at', NOW)).toBeNull();
  });

  it('rejects a token whose payload was tampered (signature no longer matches)', () => {
    const token = issueSessionToken(SECRET, { sub: 'op', provider: 'password', typ: 'at', iat: NOW, exp: NOW + 1000 });
    const [, sig] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ sub: 'attacker', provider: 'password', typ: 'at', iat: NOW, exp: NOW + 9999 }),
    ).toString('base64url');
    expect(verifySessionToken(SECRET, `${forgedPayload}.${sig}`, 'at', NOW)).toBeNull();
  });

  it('rejects an expired token', () => {
    const token = issueSessionToken(SECRET, { sub: 'op', provider: 'password', typ: 'at', iat: NOW, exp: NOW - 1 });
    expect(verifySessionToken(SECRET, token, 'at', NOW)).toBeNull();
  });

  it('rejects an access token presented in the refresh slot (wrong type)', () => {
    const token = issueSessionToken(SECRET, { sub: 'op', provider: 'password', typ: 'at', iat: NOW, exp: NOW + 1000 });
    expect(verifySessionToken(SECRET, token, 'rt', NOW)).toBeNull();
  });

  it('rejects malformed tokens without throwing', () => {
    expect(verifySessionToken(SECRET, 'not-a-token', 'at', NOW)).toBeNull();
    expect(verifySessionToken(SECRET, '.sig', 'at', NOW)).toBeNull();
    expect(verifySessionToken(SECRET, 'payload.', 'at', NOW)).toBeNull();
  });
});
