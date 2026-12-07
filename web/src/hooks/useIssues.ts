import { useCallback, useEffect, useMemo, useState } from 'react';

import { apiFetch } from '../lib/apiFetch.js';
import { usePolling } from './usePolling.js';
import type { IssueGroupView, IssuesResponse, IssueState } from '../types-events.js';

export interface UseIssuesOptions {
  sessionId?: string;
  agentGroupId?: string;
  taskId?: string;
  eventId?: string;
  states?: IssueState[];
  pollMs?: number;
}

function queryString(options: UseIssuesOptions): string {
  const params = new URLSearchParams();
  if (options.sessionId) params.set('sessionId', options.sessionId);
  if (options.agentGroupId) params.set('agentGroupId', options.agentGroupId);
  if (options.taskId) params.set('taskId', options.taskId);
  if (options.eventId) params.set('eventId', options.eventId);
  if (options.states && options.states.length > 0) params.set('states', options.states.join(','));
  params.set('limit', '500');
  return params.toString();
}

const EMPTY: IssuesResponse = {
  issues: [],
  ownerFacet: [],
  routineEventCount: 0,
  complete: true,
  scannedEventCount: 0,
  resolvedIssueKey: null,
};

const EMPTY_EVIDENCE = { raw: null, execution: null, executionTooltip: null, magnitude: null, causeChain: [] } as const;

function normalizeIssue(value: unknown): IssueGroupView | null {
  if (!value || typeof value !== 'object') return null;
  const issue = value as Partial<IssueGroupView>;
  if (typeof issue.issueKey !== 'string') return null;
  const evidence = issue.evidence;
  const evidenceComplete =
    evidence &&
    typeof evidence === 'object' &&
    (evidence.raw === null || typeof evidence.raw === 'string') &&
    (evidence.execution === null || typeof evidence.execution === 'string') &&
    (evidence.executionTooltip === undefined ||
      evidence.executionTooltip === null ||
      typeof evidence.executionTooltip === 'string') &&
    (evidence.magnitude === null || typeof evidence.magnitude === 'string') &&
    Array.isArray(evidence.causeChain) &&
    evidence.causeChain.every((line) => typeof line === 'string');
  const occurrenceCountsByAgentGroup = Array.isArray(issue.occurrenceCountsByAgentGroup)
    ? issue.occurrenceCountsByAgentGroup.filter(
        (entry): entry is { agentGroupId: string; occurrenceCount: number } =>
          Boolean(entry) && typeof entry.agentGroupId === 'string' && typeof entry.occurrenceCount === 'number',
      )
    : [];
  return {
    ...issue,
    evidence: evidenceComplete
      ? {
          ...evidence,
          executionTooltip: typeof evidence.executionTooltip === 'string' ? evidence.executionTooltip : null,
        }
      : EMPTY_EVIDENCE,
    occurrenceCountsByAgentGroup,
  } as IssueGroupView;
}

export function useIssues(options: UseIssuesOptions = {}) {
  const [data, setData] = useState<IssuesResponse>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const statesKey = options.states?.join(',') ?? '';
  const query = useMemo(
    () => queryString(options),
    [options.agentGroupId, options.sessionId, options.taskId, options.eventId, statesKey],
  );
  const pollMs = options.pollMs ?? 5000;

  const refresh = useCallback(async () => {
    try {
      const response = await apiFetch(`/api/runtime-board/issues?${query}`);
      if (!response.ok) throw new Error(`issues HTTP ${response.status}`);
      const json = (await response.json()) as Partial<IssuesResponse>;
      setData({
        issues: Array.isArray(json.issues)
          ? json.issues.map(normalizeIssue).filter((issue): issue is IssueGroupView => issue !== null)
          : [],
        ownerFacet: Array.isArray(json.ownerFacet) ? json.ownerFacet : [],
        routineEventCount: typeof json.routineEventCount === 'number' ? json.routineEventCount : 0,
        complete: typeof json.complete === 'boolean' ? json.complete : false,
        scannedEventCount: typeof json.scannedEventCount === 'number' ? json.scannedEventCount : 0,
        resolvedIssueKey: typeof json.resolvedIssueKey === 'string' ? json.resolvedIssueKey : null,
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    setData(EMPTY);
    setError(null);
    setLoading(true);
  }, [query]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  usePolling(() => void refresh(), pollMs);

  return { ...data, loading, error, refresh };
}

export function useIssue(issueKey: string | null) {
  const [data, setData] = useState<IssueGroupView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!issueKey) {
      setData(null);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setData(null);
    setError(null);
    setLoading(true);
    void apiFetch(`/api/runtime-board/issues/${encodeURIComponent(issueKey)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`issue HTTP ${response.status}`);
        const json = await response.json();
        setData(normalizeIssue(json));
        setError(null);
      })
      .catch((err: unknown) => {
        if ((err as { name?: string }).name !== 'AbortError') {
          setError(err instanceof Error ? err : new Error(String(err)));
        }
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueKey, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  return { data, loading, error, refresh };
}
