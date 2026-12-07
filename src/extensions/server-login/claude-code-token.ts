import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { captureSetupToken } from './claude-token.js';
import { switchClaudeCodeCredential } from './claude-code-credentials.js';

export async function setupClaudeCodeToken(
  directory: string,
  home: string,
  inheritedEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const configDirectory = inheritedEnv.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const setupDirectory = path.join(directory, 'token-setup');
  await mkdir(setupDirectory, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...inheritedEnv, CLAUDE_CONFIG_DIR: setupDirectory };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ])
    delete env[key];
  const token = await captureSetupToken(() =>
    spawn('script', ['-qefc', 'stty cols 1000; exec claude setup-token', '/dev/null'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );
  await switchClaudeCodeCredential(
    configDirectory,
    { mode: 'token', token },
    path.join(inheritedEnv.CLAUDE_CONFIG_DIR || home, '.claude.json'),
  );
}
