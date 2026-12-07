import fs from 'node:fs';
import path from 'node:path';

import { settingKeys } from './installation-settings.js';

export function parseEnvFileContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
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

export function readDeclaredSettingsFromEnvFile(envFile = path.join(process.cwd(), '.env')): Record<string, string> {
  let content: string;
  try {
    content = fs.readFileSync(envFile, 'utf-8');
  } catch {
    return {};
  }
  const parsed = parseEnvFileContent(content);
  const wanted = new Set(settingKeys());
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (wanted.has(key)) result[key] = value;
  }
  return result;
}
