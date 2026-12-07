import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

type Contexts = Record<string, Record<string, string>>;

function read(file: string): Contexts {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid WeChat context store');
  for (const users of Object.values(raw)) {
    if (
      !users ||
      typeof users !== 'object' ||
      Array.isArray(users) ||
      Object.values(users).some((token) => typeof token !== 'string' || !token)
    ) {
      throw new Error('Invalid WeChat context store entries');
    }
  }
  return raw as Contexts;
}

export function loadWechatContextToken(file: string, accountId: string, userId: string): string | undefined {
  return read(file)[accountId]?.[userId];
}

export function saveWechatContextToken(file: string, accountId: string, userId: string, token: string): void {
  if (!accountId || !userId || !token) return;
  const contexts = read(file);
  contexts[accountId] = { ...(contexts[accountId] ?? {}), [userId]: token };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(contexts), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
