import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { lock } from 'proper-lockfile';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
export const validClaudeCodeToken = (value: string): boolean => /^sk-ant-oat01-[A-Za-z0-9_-]{40,256}$/.test(value);

async function readConfig(file: string): Promise<{ raw: string | null; value: ObjectValue }> {
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const value: unknown = raw === null ? {} : JSON.parse(raw);
  if (!object(value)) throw new Error('login_config_invalid');
  return { raw, value };
}

async function replace(file: string, raw: string | null): Promise<void> {
  if (raw === null) return rm(file, { force: true });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, raw, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function switchClaudeCodeCredential(
  directory: string,
  next: { mode: 'oauth'; credential?: ObjectValue; account?: ObjectValue } | { mode: 'token'; token: string },
  onboardingFile?: string,
): Promise<void> {
  if (next.mode === 'token' && !validClaudeCodeToken(next.token)) throw new Error('login_token_invalid');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const settingsFile = path.join(directory, 'settings.json');
  const credentialsFile = path.join(directory, '.credentials.json');
  const release = await lock(settingsFile, { realpath: false, retries: { retries: 5, minTimeout: 100 } });
  try {
    const settings = await readConfig(settingsFile);
    const credentials = await readConfig(credentialsFile);
    const onboarding = onboardingFile ? await readConfig(onboardingFile) : undefined;
    if (settings.value.env !== undefined && !object(settings.value.env)) throw new Error('login_config_invalid');
    const env = { ...(settings.value.env as ObjectValue | undefined) };
    if (next.mode === 'oauth') {
      const oauth = next.credential ?? credentials.value.claudeAiOauth;
      if (!object(oauth) || typeof oauth.accessToken !== 'string' || !oauth.accessToken)
        throw new Error('login_oauth_missing');
      credentials.value.claudeAiOauth = oauth;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      env.CLAUDE_CODE_OAUTH_TOKEN = next.token;
      delete credentials.value.claudeAiOauth;
    }
    const updated = JSON.stringify({ ...settings.value, env }, null, 2) + '\n';
    const writes = [{ file: settingsFile, before: settings.raw, after: updated }];
    if (next.mode === 'oauth' || credentials.raw !== null)
      writes.push({
        file: credentialsFile,
        before: credentials.raw,
        after: JSON.stringify(credentials.value, null, 2) + '\n',
      });
    if (onboarding && onboardingFile)
      writes.push({
        file: onboardingFile,
        before: onboarding.raw,
        after:
          JSON.stringify(
            {
              ...onboarding.value,
              ...(next.mode === 'oauth' && next.account ? { oauthAccount: next.account } : {}),
              hasCompletedOnboarding: true,
            },
            null,
            2,
          ) + '\n',
      });
    const completed: typeof writes = [];
    try {
      for (const change of writes) {
        await replace(change.file, change.after);
        completed.push(change);
      }
    } catch (error) {
      for (const change of completed.reverse()) await replace(change.file, change.before);
      throw error;
    }
  } finally {
    await release();
  }
}
