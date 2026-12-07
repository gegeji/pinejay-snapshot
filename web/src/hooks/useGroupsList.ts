import { useCallback } from 'react';
import { apiFetch } from '../lib/apiFetch.js';
import { requestFreshQuery, useQuery } from '../lib/queryCache.js';
import type { GroupCategory } from '../lib/format.js';

export interface GroupListItem {
  agentGroupId: string;
  name: string;
  folder: string;
  createdAt: string;
  provider: string;
  modelRoutes: Array<{
    provider: string;
    model: string | null;
  }>;
  routeError?: { reason: string; routeId: string | null } | null;
  effort: string | null;
  hasConfigRow: boolean;
  boundChannels: number;
  sessions: number;
  activeSessions: number;
  lastActive: string | null;
  archivedAt: string | null;
  category: GroupCategory;
}

export interface UseGroupsListOptions {
  includeArchived?: boolean;
}

export interface UseGroupsListResult {
  groups: GroupListItem[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  meta: { dataAt: number | null; fromSnapshot: boolean };
}

const NO_GROUPS: GroupListItem[] = [];

export function useGroupsList(options: UseGroupsListOptions = {}): UseGroupsListResult {
  const { includeArchived = false } = options;
  const url = `/api/runtime-board/groups${includeArchived ? '?includeArchived=1' : ''}`;
  const { data, status, error, dataAt, fromSnapshot } = useQuery<GroupListItem[]>(
    url,
    async (signal) => {
      const res = await apiFetch(url, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return ((await res.json()) as { groups: GroupListItem[] }).groups;
    },
    {
      persist: { version: 1, revive: (stored) => (Array.isArray(stored) ? (stored as GroupListItem[]) : null) },
      refetchOnShow: false,
    },
  );
  const reread = useCallback(() => requestFreshQuery(url), [url]);
  return {
    groups: data ?? NO_GROUPS,
    loading: status === 'loading' || status === 'refreshing',
    error: error ? error.message : null,
    refresh: reread,
    meta: { dataAt, fromSnapshot },
  };
}
