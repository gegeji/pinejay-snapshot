import dns from 'node:dns/promises';
import { ADDRCONFIG } from 'node:dns';

export interface BackoffOptions {
  baseMs?: number;
  capMs?: number;
  jitterRatio?: number;
}

export const DEFAULT_CAP_MS = 24 * 60 * 60 * 1000;

export function nextDelayMs(attempt: number, opts: BackoffOptions = {}): number {
  const base = opts.baseMs ?? 1000;
  const cap = opts.capMs ?? DEFAULT_CAP_MS;
  const jitter = opts.jitterRatio ?? 0.2;
  const safeAttempt = Math.max(0, attempt - 1);
  const exp = Math.min(base * Math.pow(2, safeAttempt), cap);
  const jitterFactor = 1 + (Math.random() * 2 - 1) * jitter;
  return Math.floor(exp * jitterFactor);
}

let lastNetCheck: { at: number; ok: boolean } | null = null;
const NET_CACHE_MS = 30_000;

export async function isNetworkAvailable(): Promise<boolean> {
  const now = Date.now();
  if (lastNetCheck && now - lastNetCheck.at < NET_CACHE_MS) return lastNetCheck.ok;
  try {
    await dns.lookup('cloudflare.com', { hints: ADDRCONFIG });
    lastNetCheck = { at: now, ok: true };
    return true;
  } catch {
    lastNetCheck = { at: now, ok: false };
    return false;
  }
}

export function _resetNetworkCacheForTest(): void {
  lastNetCheck = null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function backoffWait(attempt: number, opts?: BackoffOptions): Promise<void> {
  await sleep(nextDelayMs(attempt, opts));
}
