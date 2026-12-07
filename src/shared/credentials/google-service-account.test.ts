import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  CLOUD_PLATFORM_SCOPE,
  GoogleTokenSource,
  readServiceAccount,
  signServiceAccountJwt,
  type ServiceAccount,
} from './google-service-account.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const account: ServiceAccount = {
  projectId: 'example-project',
  clientEmail: 'tts@example-project.iam.gserviceaccount.com',
  privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  tokenUri: 'https://oauth2.googleapis.com/token',
};

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

function tokenResponse(token: string, expiresIn = 3600): Response {
  return new Response(JSON.stringify({ access_token: token, expires_in: expiresIn, token_type: 'Bearer' }), {
    status: 200,
  });
}

describe('service account JWT', () => {
  it('signs an RS256 assertion for the cloud-platform scope that the public key verifies', () => {
    const jwt = signServiceAccountJwt(account, 1_800_000_000);
    const [header, claims, signature] = jwt.split('.');

    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(claims!)).toEqual({
      iss: account.clientEmail,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: account.tokenUri,
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);
  });

  it('reads the project id, email, key and token URI from the JSON file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-sa-'));
    try {
      const file = path.join(dir, 'sa.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          type: 'service_account',
          project_id: account.projectId,
          client_email: account.clientEmail,
          private_key: account.privateKey,
        }),
      );
      expect(readServiceAccount(file)).toEqual(account);
      fs.writeFileSync(file, JSON.stringify({ project_id: 'p' }));
      expect(() => readServiceAccount(file)).toThrow(/lacks client_email/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GoogleTokenSource', () => {
  it('exchanges once, reuses the token, and refreshes shortly before expiry', async () => {
    let now = 1_800_000_000_000;
    let issued = 0;
    const fetchFn = vi.fn(async (_url: string, init: { body: string }) => {
      const params = new URLSearchParams(init.body);
      expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      expect(params.get('assertion')?.split('.')).toHaveLength(3);
      issued += 1;
      return tokenResponse(`token-${issued}`);
    });
    const source = new GoogleTokenSource(fetchFn, () => now);

    expect(await source.accessToken(account)).toBe('token-1');
    now += 50 * 60_000;
    expect(await source.accessToken(account)).toBe('token-1');
    now += 6 * 60_000;
    expect(await source.accessToken(account)).toBe('token-2');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]![0]).toBe(account.tokenUri);
  });

  it('shares one exchange between concurrent callers', async () => {
    const fetchFn = vi.fn(async () => tokenResponse('shared'));
    const source = new GoogleTokenSource(fetchFn);

    const tokens = await Promise.all([source.accessToken(account), source.accessToken(account)]);

    expect(tokens).toEqual(['shared', 'shared']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('fails with the HTTP status and does not cache a failed exchange', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"error":"invalid_grant"}', { status: 400 }))
      .mockResolvedValueOnce(tokenResponse('after-retry'));
    const source = new GoogleTokenSource(fetchFn);

    await expect(source.accessToken(account)).rejects.toThrow(/HTTP 400/);
    expect(await source.accessToken(account)).toBe('after-retry');
  });
});
