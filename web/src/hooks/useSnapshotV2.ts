import { useCallback } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { markDataReady } from '../lib/loadTiming.js';
import {
  useQuery,
  requestFreshQuery,
  __resetQueryCacheForTest,
  type QueryPersist,
  type QueryStatus,
} from '../lib/queryCache.js';
import { useRealtimeSignal } from './useRealtimeSignal.js';
import type { RuntimeBoardShellSnapshot } from '../types-snapshot-v2.js';

const DEFAULT_ENDPOINT = '/api/runtime-board/snapshot?view=shell';
const DEFAULT_POLL_MS = 5000;
const REALTIME_STREAM_ENDPOINT = '/api/runtime-board/stream';
const SNAPSHOT_DIRTY_TYPES = ['snapshot-dirty'] as const;

export interface UseSnapshotV2Options {
  pollMs?: number;
  endpoint?: string;
}

export interface UseSnapshotV2Result {
  data: RuntimeBoardShellSnapshot | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
  generation: number;
  dataAt: number | null;
  fromSnapshot: boolean;
  status: QueryStatus;
}

async function readSnapshotV2(endpoint: string, signal: AbortSignal): Promise<RuntimeBoardShellSnapshot> {
  const res = await apiFetch(endpoint, { signal });
  if (!res.ok) {
    throw new Error(`snapshot v2 HTTP ${res.status}`);
  }
  const json = (await res.json()) as RuntimeBoardShellSnapshot;
  if (json.schemaVersion !== 2) {
    throw new Error(`snapshot v2 contract violation: schemaVersion=${json.schemaVersion}`);
  }
  markDataReady();
  return json;
}

const PERSIST: QueryPersist<RuntimeBoardShellSnapshot> = {
  version: 1,
  revive: (stored) => {
    const value = stored as Partial<RuntimeBoardShellSnapshot> | null;
    return value && value.schemaVersion === 2 && value.entities && Array.isArray(value.entities.sessions)
      ? (value as RuntimeBoardShellSnapshot)
      : null;
  },
};

export function useSnapshotV2(options: UseSnapshotV2Options = {}): UseSnapshotV2Result {
  const { pollMs = DEFAULT_POLL_MS, endpoint = DEFAULT_ENDPOINT } = options;
  const query = useQuery<RuntimeBoardShellSnapshot>(endpoint, (signal) => readSnapshotV2(endpoint, signal), {
    pollMs,
    persist: PERSIST,
  });

  const onDirty = useCallback(() => void requestFreshQuery(endpoint), [endpoint]);
  useRealtimeSignal(REALTIME_STREAM_ENDPOINT, SNAPSHOT_DIRTY_TYPES, onDirty);

  return {
    data: query.data,
    loading: query.status === 'loading',
    error: query.error,
    refresh: query.refresh,
    generation: query.generation,
    dataAt: query.dataAt,
    fromSnapshot: query.fromSnapshot,
    status: query.status,
  };
}

export function __resetSnapshotStoresForTest(): void {
  __resetQueryCacheForTest();
}
