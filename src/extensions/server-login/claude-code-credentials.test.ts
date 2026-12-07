import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { switchClaudeCodeCredential } from './claude-code-credentials.js';

let directory: string;
const token = `sk-ant-oat01-${'synthetic'.repeat(8)}`;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'operator-auth-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});
const read = async (name: string) => JSON.parse(await readFile(path.join(directory, name), 'utf8'));

describe('operator Claude credential mode', () => {
  it('saves a private long-lived token and clears only the superseded OAuth credential', async () => {
    await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ theme: 'dark', env: { KEEP: 'yes' } }));
    await writeFile(
      path.join(directory, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'old' }, unrelated: { keep: true } }),
    );
    await switchClaudeCodeCredential(directory, { mode: 'token', token });
    expect(await read('settings.json')).toEqual({
      theme: 'dark',
      env: { KEEP: 'yes', CLAUDE_CODE_OAUTH_TOKEN: token },
    });
    expect(await read('.credentials.json')).toEqual({ unrelated: { keep: true } });
    expect((await stat(path.join(directory, 'settings.json'))).mode & 0o777).toBe(0o600);
  });

  it('switches back to verified OAuth and removes the configured token without losing other settings', async () => {
    await writeFile(
      path.join(directory, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: token, KEEP: 'yes' }, hooks: {} }),
    );
    const credentials = { claudeAiOauth: { accessToken: 'new', refreshToken: 'refresh' } };
    await writeFile(path.join(directory, '.credentials.json'), JSON.stringify(credentials));
    await switchClaudeCodeCredential(directory, { mode: 'oauth' });
    expect(await read('settings.json')).toEqual({ env: { KEEP: 'yes' }, hooks: {} });
    expect(await read('.credentials.json')).toEqual(credentials);
  });

  it('does not disable the current token when no replacement OAuth credential exists', async () => {
    await writeFile(path.join(directory, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: token } }));
    await expect(switchClaudeCodeCredential(directory, { mode: 'oauth' })).rejects.toThrow('login_oauth_missing');
    expect((await read('settings.json')).env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
  });

  it.each(['{invalid', '[]', '{"env":[]}'])(
    'preserves malformed settings instead of overwriting them: %s',
    async (raw) => {
      await writeFile(path.join(directory, 'settings.json'), raw);
      const credentials = '{"claudeAiOauth":{"accessToken":"old"}}';
      await writeFile(path.join(directory, '.credentials.json'), credentials);
      await expect(switchClaudeCodeCredential(directory, { mode: 'token', token })).rejects.toThrow();
      expect(await readFile(path.join(directory, 'settings.json'), 'utf8')).toBe(raw);
      expect(await readFile(path.join(directory, '.credentials.json'), 'utf8')).toBe(credentials);
    },
  );

  it('rejects an invalid token before changing either credential source', async () => {
    await expect(switchClaudeCodeCredential(directory, { mode: 'token', token: 'not-a-token' })).rejects.toThrow(
      'login_token_invalid',
    );
    await expect(stat(path.join(directory, 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves the current token when the credential file cannot be read', async () => {
    const previous = '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"old-token"}}';
    await writeFile(path.join(directory, 'settings.json'), previous);
    await mkdir(path.join(directory, '.credentials.json'));
    await expect(switchClaudeCodeCredential(directory, { mode: 'token', token })).rejects.toThrow();
    expect(await readFile(path.join(directory, 'settings.json'), 'utf8')).toBe(previous);
  });

  it('restores both previous credential sources if completing onboarding fails', async () => {
    const previous = '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"old-token"}}';
    const credentials = '{"claudeAiOauth":{"accessToken":"old-oauth"}}';
    const onboarding = path.join(directory, '.claude.json');
    await writeFile(path.join(directory, 'settings.json'), previous);
    await writeFile(path.join(directory, '.credentials.json'), credentials);
    await writeFile(onboarding, '{"theme":"dark"}');
    await writeFile(`${onboarding}.${process.pid}.tmp`, 'occupied');
    await expect(switchClaudeCodeCredential(directory, { mode: 'token', token }, onboarding)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(path.join(directory, 'settings.json'), 'utf8')).toBe(previous);
    expect(await readFile(path.join(directory, '.credentials.json'), 'utf8')).toBe(credentials);
  });
});
