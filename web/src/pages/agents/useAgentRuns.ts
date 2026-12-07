import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../lib/apiFetch';
import { httpError } from '../../lib/apiError';
import type {
  AgentRunRow,
  AgentRunSegment,
  AgentRunsResponse,
} from '../../../../src/shared/contracts/shared/agent-runs-wire';

export const RUNS_PAGE_SIZE = 50;

export function agentRunsUrl(
  agentGroupId: string,
  options: { segment?: AgentRunSegment; source?: string; before?: string | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (options.segment && options.segment !== 'all') params.set('segment', options.segment);
  if (options.source) params.set('source', options.source);
  if (options.before) params.set('before', options.before);
  params.set('limit', String(options.limit ?? RUNS_PAGE_SIZE));
  return `/api/runtime-board/agent-groups/${encodeURIComponent(agentGroupId)}/runs?${params.toString()}`;
}

async function readRuns(url: string, signal?: AbortSignal): Promise<AgentRunsResponse> {
  const response = await apiFetch(url, { signal });
  if (!response.ok) throw await httpError(response);
  return (await response.json()) as AgentRunsResponse;
}

export interface AgentRunsState {
  data: AgentRunsResponse | null;
  rows: AgentRunRow[];
  loading: boolean;
  error: Error | null;
  loadingEarlier: boolean;
  earlierError: Error | null;
  loadEarlier: () => Promise<void>;
  refresh: () => Promise<void>;
}

export function useAgentRuns(
  agentGroupId: string | null,
  segment: AgentRunSegment = 'all',
  source = '',
): AgentRunsState {
  const [data, setData] = useState<AgentRunsResponse | null>(null);
  const [rows, setRows] = useState<AgentRunRow[]>([]);
  const [loading, setLoading] = useState(agentGroupId !== null);
  const [error, setError] = useState<Error | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierError, setEarlierError] = useState<Error | null>(null);
  const generation = useRef(0);
  const cursor = useRef<{ before: string | null; remaining: number }>({ before: null, remaining: 0 });

  const refresh = useCallback(async () => {
    if (!agentGroupId) return;
    const id = ++generation.current;
    setLoading(true);
    try {
      const first = await readRuns(agentRunsUrl(agentGroupId, { segment, source }));
      if (id !== generation.current) return;
      cursor.current = { before: first.nextBefore, remaining: first.remaining };
      setData(first);
      setRows(first.rows);
      setError(null);
      setEarlierError(null);
    } catch (err) {
      if (id !== generation.current) return;
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (id === generation.current) setLoading(false);
    }
  }, [agentGroupId, segment, source]);

  useEffect(() => {
    setData(null);
    setRows([]);
    void refresh();
    return () => {
      generation.current += 1;
    };
  }, [refresh]);

  const loadEarlier = useCallback(async () => {
    if (!agentGroupId || !cursor.current.before) return;
    const id = generation.current;
    setLoadingEarlier(true);
    try {
      const page = await readRuns(agentRunsUrl(agentGroupId, { segment, source, before: cursor.current.before }));
      if (id !== generation.current) return;
      cursor.current = { before: page.nextBefore, remaining: page.remaining };
      setRows((current) => {
        const known = new Set(current.map((row) => row.id));
        return [...current, ...page.rows.filter((row) => !known.has(row.id))];
      });
      setData((current) => (current ? { ...current, nextBefore: page.nextBefore, remaining: page.remaining } : page));
      setEarlierError(null);
    } catch (err) {
      if (id !== generation.current) return;
      setEarlierError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (id === generation.current) setLoadingEarlier(false);
    }
  }, [agentGroupId, segment, source]);

  return { data, rows, loading, error, loadingEarlier, earlierError, loadEarlier, refresh };
}
