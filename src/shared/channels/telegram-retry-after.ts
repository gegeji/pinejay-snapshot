export const TELEGRAM_RETRY_AFTER_MAX_MS = 24 * 60 * 60 * 1000;

export function parseTelegramRetryAfterMs(res: Pick<Response, 'headers'>, body: string): number | null {
  let retryAfter: unknown;
  try {
    retryAfter = (JSON.parse(body) as { parameters?: { retry_after?: unknown } }).parameters?.retry_after;
  } catch {
    retryAfter = res.headers.get('retry-after');
  }
  if (retryAfter === undefined || retryAfter === null) retryAfter = res.headers.get('retry-after');
  const seconds =
    typeof retryAfter === 'number' ? retryAfter : typeof retryAfter === 'string' ? Number(retryAfter) : NaN;
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(Math.round(seconds * 1000), TELEGRAM_RETRY_AFTER_MAX_MS);
}
