import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { usePolling } from './usePolling.js';
import type { RuntimeNowSnapshot } from '../../../src/shared/contracts/shared/runtime-board-wire';

export type { RuntimeNowContainer, RuntimeNowSnapshot } from '../../../src/shared/contracts/shared/runtime-board-wire';

const UNSAMPLED: RuntimeNowSnapshot = {
  sampledAt: null,
  containers: { running: null, list: null },
  resources: { hostRssMb: null, cpuLoad1m: null, dbSizeMb: null, dataDirMb: null },
  sessions: { active: null, running: null },
  cost: { todayUsd: null, todayTokens: null },
};

const DEFAULT_POLL_MS = 20_000;

export interface UseRuntimeNowResult {
  data: RuntimeNowSnapshot;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

export function useRuntimeNow(pollMs: number = DEFAULT_POLL_MS): UseRuntimeNowResult {
  const [data, setData] = useState<RuntimeNowSnapshot>(UNSAMPLED);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await apiFetch('/api/runtime-board/now');
      if (!res.ok) throw new Error(`now HTTP ${res.status}`);
      const json = (await res.json()) as Partial<RuntimeNowSnapshot>;
      setData({
        sampledAt: typeof json.sampledAt === 'string' ? json.sampledAt : null,
        containers: json.containers ?? UNSAMPLED.containers,
        resources: json.resources ?? UNSAMPLED.resources,
        sessions: json.sessions ?? UNSAMPLED.sessions,
        cost: json.cost ?? UNSAMPLED.cost,
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  usePolling(() => void refresh(), pollMs);

  return { data, loading, error, refresh };
}
