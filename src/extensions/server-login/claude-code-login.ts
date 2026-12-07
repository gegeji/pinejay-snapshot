import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile, rename, rm, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { lock } from 'proper-lockfile';
import { switchClaudeCodeCredential } from './claude-code-credentials.js';

const exec = promisify(execFile);

export async function completeClaudeCodeLogin(
  login: boolean,
  configDir: string,
  settingsDir?: string,
  inheritedEnv: NodeJS.ProcessEnv = {},
): Promise<boolean> {
  if (login && settingsDir) {
    const staging = await mkdtemp(path.join(tmpdir(), 'pinejay-claude-auth-'));
    const env = { ...inheritedEnv, CLAUDE_CONFIG_DIR: staging };
    for (const key of [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ])
      delete (env as NodeJS.ProcessEnv)[key];
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn('claude', ['auth', 'login'], { stdio: 'inherit', env });
        child.once('error', reject);
        child.once('exit', resolve);
      });
      if (code !== 0) return false;
      const { stdout } = await exec('claude', ['auth', 'status'], { env, timeout: 10_000, maxBuffer: 64 * 1024 });
      if (JSON.parse(stdout).loggedIn !== true) return false;
      const credentials = JSON.parse(await readFile(path.join(staging, '.credentials.json'), 'utf8'));
      if (!credentials.claudeAiOauth?.accessToken) throw new Error('login_oauth_missing');
      const account = JSON.parse(await readFile(path.join(staging, '.claude.json'), 'utf8')).oauthAccount;
      await switchClaudeCodeCredential(
        settingsDir,
        { mode: 'oauth', credential: credentials.claudeAiOauth, account },
        path.join(configDir, '.claude.json'),
      );
      return true;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if (login) {
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn('claude', ['--settings', '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":""}}', 'auth', 'login'], {
        stdio: 'inherit',
      });
      child.once('error', reject);
      child.once('exit', resolve);
    });
    if (code !== 0) return false;
  }
  let authenticated = false;
  try {
    const args = login
      ? ['--settings', '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":""}}', 'auth', 'status']
      : ['auth', 'status'];
    const { stdout } = await exec('claude', args, { timeout: 10_000, maxBuffer: 64 * 1024 });
    authenticated = JSON.parse(stdout).loggedIn === true;
  } catch {
    return false;
  }
  if (!authenticated) return false;
  const config = path.join(configDir, '.claude.json');
  const release = await lock(config, { realpath: false, retries: { retries: 5, minTimeout: 100, maxTimeout: 500 } });
  const temporary = `${config}.${process.pid}.tmp`;
  try {
    const current = JSON.parse(await readFile(config, 'utf8'));
    if (!current || Array.isArray(current) || typeof current !== 'object') throw new Error('login_config_invalid');
    if (current.hasCompletedOnboarding === true) return true;
    await writeFile(temporary, JSON.stringify({ ...current, hasCompletedOnboarding: true }, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    await rename(temporary, config);
    return true;
  } finally {
    await rm(temporary, { force: true });
    await release();
  }
}
