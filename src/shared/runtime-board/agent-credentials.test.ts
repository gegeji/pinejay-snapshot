import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../db/connection.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';
import {
  createAgentCredentialVerifier,
  issueAgentCredential,
  listAgentCredentials,
  revokeAgentCredential,
} from './agent-credentials.js';

let dir: string;
let file: string;

beforeEach(() => {
  initMigratedTestDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-agent-credential-store-'));
  file = path.join(dir, 'runtime-board', 'agent-credentials.json');
});

afterEach(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('agent credential store', () => {
  it('returns the secret once and stores only its digest, readable by the owner only', () => {
    const { secret, credential } = issueAgentCredential(file, { name: 'reader', scope: 'read', createdBy: 'operator' });
    expect(secret).toMatch(/^npa_[A-Za-z0-9_-]{43}$/);
    const stored = fs.readFileSync(file, 'utf8');
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain(secret.slice(4));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(credential).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}$/),
      name: 'reader',
      scope: 'read',
      createdAt: expect.any(String),
      createdBy: 'operator',
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(listAgentCredentials(file)).toEqual([credential]);
    expect(JSON.stringify(listAgentCredentials(file))).not.toContain('sha256');
  });

  it('refuses a reused name, a bad name and an unknown scope', () => {
    issueAgentCredential(file, { name: 'reader', scope: 'read', createdBy: 'operator' });
    expect(() => issueAgentCredential(file, { name: 'reader', scope: 'write', createdBy: 'operator' })).toThrow(
      /already exists/,
    );
    expect(() => issueAgentCredential(file, { name: 'Has Space', scope: 'read', createdBy: 'operator' })).toThrow(
      /--name/,
    );
    expect(() => issueAgentCredential(file, { name: 'admin', scope: 'all', createdBy: 'operator' })).toThrow(/--scope/);
  });

  it('verifies by digest and sees a revocation on the next check', () => {
    const verify = createAgentCredentialVerifier(file);
    expect(verify(`npa_${'A'.repeat(43)}`)).toEqual({ kind: 'unknown' });
    const { secret, credential } = issueAgentCredential(file, {
      name: 'writer',
      scope: 'write',
      createdBy: 'operator',
    });
    expect(verify(secret)).toEqual({
      kind: 'valid',
      identity: { id: credential.id, name: 'writer', scope: 'write', actorId: 'agent:writer' },
    });
    expect(verify(`${secret}x`)).toEqual({ kind: 'unknown' });
    revokeAgentCredential(file, credential.id);
    expect(verify(secret)).toMatchObject({ kind: 'revoked', identity: { id: credential.id } });
  });
});
