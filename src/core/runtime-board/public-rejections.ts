import { recordRuntimeEvent, type RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';

export type PublicRejectionReason = 'host' | 'origin' | 'unauthenticated' | 'not-configured';

export const REJECTION_WINDOW_MS = 10 * 60 * 1000;
const MAX_TRACKED_CLIENTS = 1000;
const REPORTED_CLIENTS = 20;
const PATHS_PER_CLIENT = 5;
const MAX_PATH_LENGTH = 120;

interface ClientTally {
  count: number;
  paths: Set<string>;
}

export interface PublicRejectionLog {
  record(reason: PublicRejectionReason, clientIp: string | null, pathname: string): void;
  close(): void;
}

export function createPublicRejectionLog(
  deps: {
    record?: (input: RecordRuntimeEventInput) => void;
    now?: () => number;
    windowMs?: number;
  } = {},
): PublicRejectionLog {
  const write = deps.record ?? recordRuntimeEvent;
  const now = deps.now ?? (() => Date.now());
  const windowMs = deps.windowMs ?? REJECTION_WINDOW_MS;

  let windowStart = now();
  let total = 0;
  let untrackedRequests = 0;
  const byReason: Partial<Record<PublicRejectionReason, number>> = {};
  const clients = new Map<string, ClientTally>();

  const flush = (): void => {
    const windowEnd = now();
    if (total > 0) {
      const top = [...clients.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, REPORTED_CLIENTS)
        .map(([clientIp, tally]) => ({ clientIp, count: tally.count, paths: [...tally.paths] }));
      try {
        write({
          severity: 'info',
          summary: `Public listener rejected ${total} request(s) from ${clients.size}${untrackedRequests ? '+' : ''} address(es)`,
          detail: {
            kind: 'security.public-requests-rejected',
            windowStart: new Date(windowStart).toISOString(),
            windowEnd: new Date(windowEnd).toISOString(),
            total,
            byReason: { ...byReason },
            clients: top,
            untrackedRequests,
          },
        });
      } catch {}
    }
    windowStart = windowEnd;
    total = 0;
    untrackedRequests = 0;
    for (const key of Object.keys(byReason)) delete byReason[key as PublicRejectionReason];
    clients.clear();
  };

  const timer = setInterval(flush, windowMs);
  timer.unref();

  return {
    record(reason, clientIp, pathname) {
      total += 1;
      byReason[reason] = (byReason[reason] ?? 0) + 1;
      const key = clientIp ?? 'unknown';
      let tally = clients.get(key);
      if (!tally) {
        if (clients.size >= MAX_TRACKED_CLIENTS) {
          untrackedRequests += 1;
          return;
        }
        tally = { count: 0, paths: new Set() };
        clients.set(key, tally);
      }
      tally.count += 1;
      if (tally.paths.size < PATHS_PER_CLIENT) tally.paths.add(pathname.slice(0, MAX_PATH_LENGTH));
    },
    close() {
      clearInterval(timer);
      flush();
    },
  };
}
