import fs from 'fs';
import os from 'os';
import path from 'path';
import { log } from './log.js';
import { rehearsalConfigRoot } from './runtime/rehearsal-mode.js';
import { readStorageRootsConfig } from './storage/roots-config.js';
import { defaultConfigRoot, loadStorageRoots } from './storage/roots.js';

export function readEnvFile(keys: string[]): Record<string, string> {
  const wanted = new Set(keys);
  const parsed = parseEnvContent(readEnvContent());
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (wanted.has(key)) result[key] = value;
  }
  return result;
}

export function defaultEnvFile(home: string = os.homedir()): string {
  const rehearsal = rehearsalConfigRoot();
  if (rehearsal) return path.join(rehearsal, 'credentials.env');
  const declared = readStorageRootsConfig(home);
  if (declared || process.env.NANOCLAW_CONFIG_ROOT) {
    return path.join(loadStorageRoots({ home, rootsConfig: declared }).configRoot, 'credentials.env');
  }
  const external = path.join(defaultConfigRoot(home), 'credentials.env');
  return fs.existsSync(external) ? external : path.join(process.cwd(), '.env');
}

export function readEnvContent(envFile = defaultEnvFile()): string {
  try {
    return fs.readFileSync(envFile, 'utf-8');
  } catch (err) {
    log.debug('.env file not found, using defaults', { err });
    return '';
  }
}

export function parseEnvContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value) result[key] = value;
  }

  return result;
}
