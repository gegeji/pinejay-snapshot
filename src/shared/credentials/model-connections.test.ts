import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelConnections } from './model-connections.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.restoreAllMocks();
});

function fixture(content = '', baseEnv: NodeJS.ProcessEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-connections-'));
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE api_outlets (id TEXT PRIMARY KEY, name TEXT, upstream TEXT, auth_env_var TEXT,
    protocol_family TEXT, rpm_limit INTEGER, fallback_outlet_id TEXT, created_at TEXT, upstream_auth TEXT);
    CREATE TABLE api_outlet_credentials (id TEXT, outlet_id TEXT, env_var TEXT, created_at TEXT);`);
  const file = path.join(root, 'credentials.env');
  fs.writeFileSync(file, content);
  const onChange = vi.fn();
  const connections = new ModelConnections({ db, credentialFile: file, stateRoot: root, baseEnv, onChange });
  cleanup.push(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, db, file, onChange, connections };
}

describe('model API connections', () => {
  function oauth(content = 'OTHER_SECRET=untouched\n', baseEnv: NodeJS.ProcessEnv = {}) {
    const f = fixture(content, baseEnv);
    f.db
      .prepare(
        `INSERT INTO api_outlets VALUES ('claude-oauth','Claude','https://api.anthropic.com',
      'CLAUDE_CODE_OAUTH_TOKEN','anthropic',NULL,NULL,'now','bearer')`,
      )
      .run();
    f.connections.reload();
    return f;
  }

  it('saves subscription credentials and publishes them without exposing or rerouting them', () => {
    const token = `sk-ant-oat01-${'t'.repeat(96)}`;
    const f = oauth('OTHER_SECRET=untouched\nCLAUDE_CODE_OAUTH_TOKEN=old\n');
    expect(f.connections.saveClaudeOAuth(token)).toBeUndefined();
    expect(f.connections.snapshot().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(f.file, 'utf8')).toBe(`OTHER_SECRET=untouched\nCLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
    expect(JSON.stringify(f.connections.describe('claude', 'oauth'))).not.toContain(token);
    f.connections.configure({ id: 'other', runtime: 'claude', baseUrl: 'https://example.test', apiKey: 'other-key' });
    f.connections.saveClaudeOAuth(token);
    expect(f.connections.snapshot().registry.outlets.get('other')).toBeDefined();
    f.connections.reload();
    expect(f.connections.snapshot().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
  });

  it('keeps the existing file and snapshot on save failure and refuses environment overrides', () => {
    const token = `sk-ant-oat01-${'t'.repeat(96)}`;
    const f = oauth('CLAUDE_CODE_OAUTH_TOKEN=old\n');
    const before = f.connections.snapshot();
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk failure');
    });
    expect(() => f.connections.saveClaudeOAuth(token)).toThrow('disk failure');
    expect(fs.readFileSync(f.file, 'utf8')).toBe('CLAUDE_CODE_OAUTH_TOKEN=old\n');
    expect(f.connections.snapshot()).toBe(before);
    const override = oauth('', { CLAUDE_CODE_OAUTH_TOKEN: 'override' });
    expect(() => override.connections.saveClaudeOAuth(token)).toThrow('login_token_env_override');
    expect(() => f.connections.saveClaudeOAuth('bad\nINJECT=1')).toThrow('login_token_invalid');
  });

  it('saves a custom service and key together, publishes it and survives a reload', () => {
    const { connections, file, onChange } = fixture('OTHER_SECRET=leave-me\n');
    const result = connections.configure({
      id: 'example-relay',
      runtime: 'claude',
      baseUrl: 'https://example.com',
      apiKey: 'custom-value',
    });
    expect(result).toMatchObject({
      id: 'example-relay',
      base_url: 'https://example.com',
      credential_configured: true,
      applied: true,
    });
    const outlet = connections.snapshot().registry.outlets.get('example-relay')!;
    expect(connections.snapshot().env[outlet.authEnvVar]).toBe('custom-value');
    expect(connections.snapshot().env.OTHER_SECRET).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toContain('OTHER_SECRET=leave-me');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain('custom-value');
    connections.reload();
    expect(connections.snapshot().env[outlet.authEnvVar]).toBe('custom-value');
  });

  it('keeps service keys separate and does not overwrite an existing shared variable', () => {
    const { connections } = fixture('ANTHROPIC_API_KEY=legacy-value\n');
    for (const id of ['a-b', 'a_b'])
      connections.configure({ id, runtime: 'claude', baseUrl: 'https://example.test', apiKey: id });
    const snapshot = connections.snapshot();
    expect(snapshot.env[snapshot.registry.outlets.get('a-b')!.authEnvVar]).toBe('a-b');
    expect(snapshot.env[snapshot.registry.outlets.get('a_b')!.authEnvVar]).toBe('a_b');
    expect(snapshot.env.ANTHROPIC_API_KEY).toBe('legacy-value');
  });

  it('reports all four modes, including a missing OAuth login without leaking tokens', () => {
    const { connections, db, root } = fixture('CLAUDE_CODE_OAUTH_TOKEN=oauth-secret\n');
    db.prepare(
      `INSERT INTO api_outlets VALUES ('claude-oauth','Claude','https://api.anthropic.com',
      'CLAUDE_CODE_OAUTH_TOKEN','anthropic',NULL,NULL,'now','bearer')`,
    ).run();
    connections.configure({
      id: 'claude-api',
      runtime: 'claude',
      baseUrl: 'https://claude.test',
      apiKey: 'claude-secret',
    });
    connections.configure({ id: 'gpt-api', runtime: 'codex', baseUrl: 'https://gpt.test', apiKey: 'gpt-secret' });
    expect(connections.describe('claude', 'api-key', 'claude-api')).toMatchObject({
      type: 'claude-api',
      credential_configured: true,
    });
    expect(connections.describe('codex', 'api-key', 'gpt-api')).toMatchObject({
      type: 'codex-api',
      credential_configured: true,
    });
    expect(connections.describe('claude', 'oauth')).toMatchObject({
      type: 'claude-oauth',
      credential_configured: true,
    });
    expect(connections.describe('codex', 'oauth')).toMatchObject({ type: 'codex-oauth', credential_configured: false });
    fs.mkdirSync(path.join(root, 'codex-auth'));
    fs.writeFileSync(
      path.join(root, 'codex-auth/auth.json'),
      JSON.stringify({ tokens: { access_token: 'login-secret' } }),
    );
    expect(connections.describe('codex', 'oauth')).toMatchObject({ credential_configured: true });
    expect(JSON.stringify(connections.list())).not.toContain('secret');
    expect(connections.describe('claude', 'api-key', 'gpt-api')).toMatchObject({ error: 'protocol-mismatch' });
  });

  it('rejects invalid changes before writing files or publishing a new snapshot', () => {
    const { connections, file, db, onChange } = fixture();
    const before = connections.snapshot();
    for (const input of [
      { id: 'claude-oauth', runtime: 'claude' as const, baseUrl: 'https://example.test', apiKey: 'key' },
      { id: 'codex-oauth', runtime: 'codex' as const, baseUrl: 'https://example.test', apiKey: 'key' },
      { id: 'custom', runtime: 'claude' as const, baseUrl: 'https://user:secret@example.test', apiKey: 'key' },
      { id: 'custom', runtime: 'claude' as const, baseUrl: 'https://example.test', apiKey: 'key\nSECOND=leak' },
    ])
      expect(() => connections.configure(input)).toThrow();
    expect(connections.snapshot()).toBe(before);
    expect(fs.readFileSync(file, 'utf8')).toBe('');
    expect(db.prepare('SELECT count(*) AS n FROM api_outlets').get()).toEqual({ n: 0 });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('rolls back the outlet and keeps the live snapshot if the credential write fails', () => {
    const { connections, db } = fixture();
    const before = connections.snapshot();
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('disk failure');
    });
    expect(() =>
      connections.configure({ id: 'custom', runtime: 'claude', baseUrl: 'https://example.test', apiKey: 'key' }),
    ).toThrow('disk failure');
    expect(connections.snapshot()).toBe(before);
    expect(db.prepare('SELECT count(*) AS n FROM api_outlets').get()).toEqual({ n: 0 });
  });
});
