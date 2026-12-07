import crypto from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  buildStorageState,
  buildUploadArgs,
  decryptCookieValue,
  deriveKey,
  parseArgs,
  type EdgeCookieRow,
} from './x-auth-sync.js';

const key = deriveKey('test-safe-storage-password');

// Encrypt the way Edge does for cookie database version 24 and later.
function edgeRow(name: string, value: string, overrides: Partial<EdgeCookieRow> = {}): EdgeCookieRow {
  const hostKey = overrides.host_key ?? '.x.com';
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const plain = Buffer.concat([crypto.createHash('sha256').update(hostKey).digest(), Buffer.from(value)]);
  return {
    host_key: hostKey,
    name,
    path: '/',
    encrypted_value: Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()]),
    // 2100-01-01 in microseconds since 1601-01-01.
    expires_utc: (4_102_444_800 + 11_644_473_600) * 1_000_000,
    is_secure: 1,
    is_httponly: 1,
    samesite: 0,
    ...overrides,
  };
}

describe('decryptCookieValue', () => {
  it('strips the host digest that cookie database version 24 prepends', () => {
    expect(decryptCookieValue(edgeRow('auth_token', 'secret-token'), key, 24)).toBe('secret-token');
  });

  it('rejects a value whose digest belongs to another host', () => {
    const row = { ...edgeRow('auth_token', 'secret-token'), host_key: '.example.com' };
    expect(() => decryptCookieValue(row, key, 24)).toThrow('host check');
  });
});

describe('buildStorageState', () => {
  it('converts Edge rows into Playwright cookies', () => {
    const state = buildStorageState(
      [edgeRow('auth_token', 'a'), edgeRow('ct0', 'c', { is_httponly: 0, samesite: 1 })],
      key,
      24,
    );
    expect(state.origins).toEqual([]);
    expect(state.cookies).toEqual([
      {
        name: 'auth_token',
        value: 'a',
        domain: '.x.com',
        path: '/',
        expires: 4_102_444_800,
        httpOnly: true,
        secure: true,
        sameSite: 'None',
      },
      {
        name: 'ct0',
        value: 'c',
        domain: '.x.com',
        path: '/',
        expires: 4_102_444_800,
        httpOnly: false,
        secure: true,
        sameSite: 'Lax',
      },
    ]);
  });

  it('refuses when Edge has no live X login', () => {
    expect(() => buildStorageState([edgeRow('ct0', 'c')], key, 24)).toThrow('missing auth_token');
    const expired = edgeRow('auth_token', 'a', { expires_utc: 11_644_473_600 * 1_000_000 + 1 });
    expect(() => buildStorageState([expired, edgeRow('ct0', 'c')], key, 24)).toThrow('missing auth_token');
  });
});

describe('parseArgs and upload command', () => {
  it('requires an explicit upload destination but permits a local dry run', () => {
    expect(() => parseArgs([])).toThrow('upload requires explicit');
    expect(() => parseArgs(['--remote', 'my-server'])).toThrow('upload requires explicit');
    const dryRun = parseArgs(['--dry-run']);
    expect(dryRun).toMatchObject({ dryRun: true, remote: '', remoteUser: '', remotePath: '' });
    expect(() => buildUploadArgs(dryRun)).toThrow('upload requires explicit');
  });

  it('uploads only to the explicitly supplied server, user and path', () => {
    const options = parseArgs([
      '--remote',
      'my-server',
      '--remote-user',
      'assistant',
      '--remote-path',
      '/srv/assistant/state/x-auth/storage-state.json',
    ]);
    expect(buildUploadArgs(options)).toEqual([
      'my-server',
      'sudo',
      '-u',
      'assistant',
      'sh',
      '-c',
      `"umask 077 && mkdir -p /srv/assistant/state/x-auth && cat > /srv/assistant/state/x-auth/storage-state.json.upload && mv /srv/assistant/state/x-auth/storage-state.json.upload /srv/assistant/state/x-auth/storage-state.json && stat -c '%U %a %s' /srv/assistant/state/x-auth/storage-state.json"`,
    ]);
  });

  it('rejects values the remote shell would interpret', () => {
    expect(() => parseArgs(['--remote-path', '/tmp/a;rm -rf ~.json'])).toThrow('unsafe --remote-path');
    expect(() => parseArgs(['--remote-path', '/data/../etc/x.json'])).toThrow('unsafe --remote-path');
    expect(() => parseArgs(['--remote', 'host $(id)'])).toThrow('unsafe --remote');
    expect(() => parseArgs(['--dry-run', '--remote-user', 'user;id'])).toThrow('unsafe --remote-user');
  });
});
