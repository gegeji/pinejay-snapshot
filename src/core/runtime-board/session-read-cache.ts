import fs from 'fs';

const RACY_WINDOW_MS = 1000;

export interface ExpiringRead<T> {
  value: T;
  validUntilMs: number;
}

interface Entry {
  signature: string;
  value: unknown;
  validUntilMs: number;
}

interface FileSignature {
  signature: string;
  newestMtimeMs: number;
}

function statOrNull(file: string): fs.Stats | null {
  try {
    return fs.statSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function databaseSignature(dbPath: string): FileSignature | null {
  const main = statOrNull(dbPath);
  if (!main) return null;
  const wal = statOrNull(`${dbPath}-wal`);
  return {
    signature: `${main.mtimeMs}:${main.size}|${wal ? `${wal.mtimeMs}:${wal.size}` : '-'}`,
    newestMtimeMs: Math.max(main.mtimeMs, wal?.mtimeMs ?? 0),
  };
}

export class SessionReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly seen = new Set<string>();

  read<T>(key: string, dbPath: string, nowMs: number, load: () => ExpiringRead<T>): T {
    const cacheKey = `${key}\u0000${dbPath}`;
    this.seen.add(cacheKey);
    const before = databaseSignature(dbPath);
    const hit = this.entries.get(cacheKey);
    if (before && hit && hit.signature === before.signature && nowMs < hit.validUntilMs) {
      return hit.value as T;
    }
    this.entries.delete(cacheKey);
    const result = load();
    if (before && before.newestMtimeMs <= Date.now() - RACY_WINDOW_MS) {
      this.entries.set(cacheKey, {
        signature: before.signature,
        value: result.value,
        validUntilMs: result.validUntilMs,
      });
    }
    return result.value;
  }

  sweep(): void {
    for (const key of this.entries.keys()) {
      if (!this.seen.has(key)) this.entries.delete(key);
    }
    this.seen.clear();
  }

  clear(): void {
    this.entries.clear();
    this.seen.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
