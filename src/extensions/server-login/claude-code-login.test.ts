import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { completeClaudeCodeLogin } from './claude-code-login.js';

let directory: string;
let config: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'claude-onboarding-'));
  config = path.join(directory, '.claude.json');
  vi.stubEnv('HOME', directory);
  vi.stubEnv('CLAUDE_CONFIG_DIR', directory);
  vi.stubEnv('PATH', `${directory}:${process.env.PATH}`);
  await writeFile(config, JSON.stringify({ oauthAccount: { accountUuid: 'synthetic' }, theme: 'dark' }));
  await writeFile(path.join(directory, 'status.json'), '{"loggedIn":true}');
  await writeFile(path.join(directory, 'login-exit'), '0');
  await writeFile(
    path.join(directory, 'claude'),
    `#!/bin/sh
if [ "$1" = --settings ]; then shift 2; fi
if [ "$2" = status ]; then cat "$CLAUDE_CONFIG_DIR/status.json"; exit 0; fi
exit "$(cat "$CLAUDE_CONFIG_DIR/login-exit")"
`,
    { mode: 0o700 },
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
describe('ordinary-account Claude Code login completion', () => {
  it('repairs a previously authenticated account and preserves account and user settings', async () => {
    expect(JSON.parse(await readFile(config, 'utf8')).hasCompletedOnboarding).toBeUndefined();
    expect(await completeClaudeCodeLogin(false, directory)).toBe(true);
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({
      oauthAccount: { accountUuid: 'synthetic' },
      theme: 'dark',
      hasCompletedOnboarding: true,
    });
    expect((await stat(config)).mode & 0o777).toBe(0o600);
    const saved = (await stat(config)).mtimeMs;
    expect(await completeClaudeCodeLogin(false, directory)).toBe(true);
    expect((await stat(config)).mtimeMs).toBe(saved);
  });
  it('finishes onboarding only after successful CLI login and verified authentication', async () => {
    expect(await completeClaudeCodeLogin(true, directory)).toBe(true);
    expect(JSON.parse(await readFile(config, 'utf8')).hasCompletedOnboarding).toBe(true);
  });
  it('does not change onboarding after failed login, even with older cached credentials', async () => {
    await writeFile(path.join(directory, 'login-exit'), '1');
    const before = await readFile(config, 'utf8');
    expect(await completeClaudeCodeLogin(true, directory)).toBe(false);
    expect(await readFile(config, 'utf8')).toBe(before);
  });
  it('does not mark an unauthenticated account complete', async () => {
    await writeFile(path.join(directory, 'status.json'), '{"loggedIn":false}');
    const before = await readFile(config, 'utf8');
    expect(await completeClaudeCodeLogin(true, directory)).toBe(false);
    expect(await completeClaudeCodeLogin(false, directory)).toBe(false);
    expect(await readFile(config, 'utf8')).toBe(before);
  });
  it.each([0, 1])('stages replacement OAuth and keeps the previous mode on failure (exit %s)', async (exitCode) => {
    const settings = path.join(directory, 'settings.json');
    const credentials = path.join(directory, '.credentials.json');
    await writeFile(settings, '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"old-token","KEEP":"yes"}}');
    await writeFile(credentials, '{"claudeAiOauth":{"accessToken":"old"},"other":true}');
    await writeFile(
      path.join(directory, 'claude'),
      `#!/bin/sh
if [ "$2" = status ]; then echo '{"loggedIn":true}'; exit 0; fi
printf '%s' '{"claudeAiOauth":{"accessToken":"replacement","refreshToken":"refresh"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
printf '%s' '{"oauthAccount":{"accountUuid":"replacement"}}' > "$CLAUDE_CONFIG_DIR/.claude.json"
exit ${exitCode}
`,
      { mode: 0o700 },
    );
    expect(await completeClaudeCodeLogin(true, directory, directory, process.env)).toBe(exitCode === 0);
    const saved = JSON.parse(await readFile(settings, 'utf8'));
    const auth = JSON.parse(await readFile(credentials, 'utf8'));
    expect(saved.env.KEEP).toBe('yes');
    expect(auth.other).toBe(true);
    expect(saved.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(exitCode === 0 ? undefined : 'old-token');
    expect(auth.claudeAiOauth.accessToken).toBe(exitCode === 0 ? 'replacement' : 'old');
    expect(JSON.parse(await readFile(config, 'utf8')).oauthAccount.accountUuid).toBe(
      exitCode === 0 ? 'replacement' : 'synthetic',
    );
  });
  it('preserves malformed configuration instead of replacing user settings', async () => {
    await writeFile(config, '{invalid');
    await expect(completeClaudeCodeLogin(false, directory)).rejects.toThrow();
    expect(await readFile(config, 'utf8')).toBe('{invalid');
  });
});
