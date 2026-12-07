import fs from 'fs';

import { resolveCredentialProviderFromEnvContent } from '../src/shared/credentials/credential-provider-env.js';
import { defaultEnvFile, readEnvContent } from '../src/shared/env.js';
import { log } from '../src/shared/log.js';
import { emitStatus } from './status.js';

interface Args {
  mode: 'check' | 'create';
  value?: string;
  readStdin?: boolean;
}

export type CredentialStatus = { status: 'configured'; envVar: string } | { status: 'missing' };

export function parseArgs(args: string[]): Args {
  let mode: 'check' | 'create' = 'check';
  let value: string | undefined;
  let readStdin = false;

  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    const val = args[i + 1];
    switch (key) {
      case '--check':
        mode = 'check';
        break;
      case '--create':
        mode = 'create';
        break;
      case '--value':
        value = val;
        i++;
        break;
      case '--stdin':
        readStdin = true;
        break;
    }
  }

  return { mode, value, ...(readStdin ? { readStdin: true } : {}) };
}

export function credentialStatusFromEnvContent(content: string): CredentialStatus {
  const resolved = resolveCredentialProviderFromEnvContent(content);
  if (resolved.status === 'configured') {
    return { status: 'configured', envVar: resolved.actualEnvVar ?? resolved.targetEnvVar };
  }
  return { status: 'missing' };
}

export function setEnvValue(content: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${escapeRegex(key)}=.*$`, 'm');
  if (pattern.test(content)) {
    const replaced = content.replace(pattern, line);
    return replaced.endsWith('\n') ? replaced : `${replaced}\n`;
  }
  const prefix = content.trimEnd();
  return `${prefix ? `${prefix}\n` : ''}${line}\n`;
}

export function credentialEnvVarForValue(value: string, fallbackEnvVar: string): string {
  return value.trim().startsWith('sk-ant-oat') ? 'CLAUDE_CODE_OAUTH_TOKEN' : fallbackEnvVar;
}

export function writeCredentialEnvFile(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  // writeFileSync's mode applies only on creation. Enforce it again so an
  // existing 0644 legacy .env cannot retain group/world readability.
  fs.chmodSync(filePath, 0o600);
}

export async function run(args: string[]): Promise<void> {
  const { mode, value, readStdin } = parseArgs(args);
  const envPath = defaultEnvFile();
  const content = readEnvContent(envPath);
  const current = resolveCredentialProviderFromEnvContent(content, process.env);

  if (mode === 'check') {
    emitCredentialStatus(credentialStatusFromEnvContent(content));
    return;
  }

  const suppliedValue = value ?? (readStdin ? fs.readFileSync(0, 'utf8') : undefined);
  if (!suppliedValue?.trim()) {
    emitStatus('AUTH', {
      STATUS: 'failed',
      ERROR: 'missing_value_for_create',
      LOG: 'logs/setup.log',
    });
    process.exit(2);
  }

  const token = suppliedValue.trim();
  const targetEnvVar = credentialEnvVarForValue(token, current.targetEnvVar);
  const providerKey = targetEnvVar === 'CLAUDE_CODE_OAUTH_TOKEN' ? 'claude-oauth' : current.providerKey;
  writeCredentialEnvFile(envPath, setEnvValue(content, targetEnvVar, token));
  log.info('Wrote provider credential to .env', {
    envVar: targetEnvVar,
    provider: providerKey,
  });
  emitStatus('AUTH', {
    API_KEY_PRESENT: true,
    ENV_VAR: targetEnvVar,
    PROVIDER: providerKey,
    STATUS: 'success',
    LOG: 'logs/setup.log',
  });
}

function emitCredentialStatus(status: CredentialStatus): void {
  if (status.status === 'configured') {
    emitStatus('AUTH', {
      API_KEY_PRESENT: true,
      ENV_VAR: status.envVar,
      STATUS: 'success',
      LOG: 'logs/setup.log',
    });
    return;
  }
  emitStatus('AUTH', {
    API_KEY_PRESENT: false,
    STATUS: 'missing',
    LOG: 'logs/setup.log',
  });
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
