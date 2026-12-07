import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { scrubAllClaudeOauthCredentials, scrubClaudeOauthCredential } from './claude.js';

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'claude-oauth-scrub-test-'));
}

describe('Claude OAuth credential hygiene', () => {
  let root: string;

  beforeEach(() => {
    root = mkTmp();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('deletes a legacy file containing only claudeAiOauth', () => {
    const shared = path.join(root, '.claude-shared');
    fs.mkdirSync(shared);
    const credential = path.join(shared, '.credentials.json');
    fs.writeFileSync(credential, JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r' } }));

    expect(scrubClaudeOauthCredential(shared)).toBe(true);
    expect(fs.existsSync(credential)).toBe(false);
  });

  it('preserves unrelated credential sections while removing claudeAiOauth', () => {
    const shared = path.join(root, '.claude-shared');
    fs.mkdirSync(shared);
    const credential = path.join(shared, '.credentials.json');
    fs.writeFileSync(
      credential,
      JSON.stringify({
        claudeAiOauth: { accessToken: 'a', refreshToken: 'r' },
        mcpOAuth: { example: { accessToken: 'mcp-token' } },
      }),
    );

    expect(scrubClaudeOauthCredential(shared)).toBe(true);
    expect(JSON.parse(fs.readFileSync(credential, 'utf8'))).toEqual({
      mcpOAuth: { example: { accessToken: 'mcp-token' } },
    });
    expect(fs.statSync(credential).mode & 0o777).toBe(0o600);
  });

  it('removes an unparseable credential file instead of mounting ambiguous secrets', () => {
    const shared = path.join(root, '.claude-shared');
    fs.mkdirSync(shared);
    const credential = path.join(shared, '.credentials.json');
    fs.writeFileSync(credential, '{broken');

    expect(scrubClaudeOauthCredential(shared)).toBe(true);
    expect(fs.existsSync(credential)).toBe(false);
  });

  it('scrubs every persisted group and reports the fleet result', () => {
    for (const group of ['a', 'b']) {
      const shared = path.join(root, group, '.claude-shared');
      fs.mkdirSync(shared, { recursive: true });
      fs.writeFileSync(
        path.join(shared, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { refreshToken: group } }),
      );
    }
    fs.mkdirSync(path.join(root, 'without-credential'));

    expect(scrubAllClaudeOauthCredentials(root)).toEqual({ scanned: 3, scrubbed: 2, failed: 0 });
    expect(fs.existsSync(path.join(root, 'a', '.claude-shared', '.credentials.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'b', '.claude-shared', '.credentials.json'))).toBe(false);
  });
});
