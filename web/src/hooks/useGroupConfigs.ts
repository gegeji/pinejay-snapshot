import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch.js';

export const RUNTIME_CHANNELS = ['codex-oauth', 'codex-api-key', 'claude-oauth', 'claude-api-key'] as const;
export type RuntimeChannel = (typeof RUNTIME_CHANNELS)[number];

export interface GroupConfigMountView {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

export interface GroupConfigContainerView {
  runtimeRoutes: {
    defaultRoute: string;
    routes: Record<
      string,
      {
        channel: RuntimeChannel;
        model: string;
        outlet?: string;
        serviceTier?: 'default' | 'fast';
      }
    >;
  } | null;
  effort: string | null;
  imageTag: string | null;
  assistantName: string | null;
  maxMessagesPerPrompt: number | null;
  cliScope: string;
  skills: string[] | 'all';
  mcpServers: Record<string, unknown>;
  packagesApt: string[];
  packagesNpm: string[];
  additionalMounts: GroupConfigMountView[];
}

export interface GroupConfigFlagsView {
  skillUsageRetentionDays: number | null;
  agentlyMailEnabled: boolean;
}

export interface GroupConfigRevision {
  id: string | null;
  number: number | null;
  savedAt: string | null;
  savedBy: string | null;
}

export interface GroupConfigView {
  agentGroupId: string;
  name: string;
  folder: string;
  hasConfigRow: boolean;
  updatedAt: string | null;
  container: GroupConfigContainerView;
  flags: GroupConfigFlagsView;
  revision?: GroupConfigRevision | null;
}

export interface RouteOutlet {
  id: string;
  protocolFamily: 'anthropic' | 'openai';
}

export interface UseGroupConfigsResult {
  groups: GroupConfigView[];
  outlets: RouteOutlet[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<GroupConfigView[] | null>;
}

export function useGroupConfigs(): UseGroupConfigsResult {
  const [groups, setGroups] = useState<GroupConfigView[]>([]);
  const [outlets, setOutlets] = useState<RouteOutlet[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqId = useRef(0);

  const refresh = useCallback(async (): Promise<GroupConfigView[] | null> => {
    const id = ++reqId.current;
    setLoading(true);
    try {
      const res = await apiFetch('/api/runtime-board/group-configs');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { groups: GroupConfigView[]; outlets?: RouteOutlet[] };
      if (id !== reqId.current) return null;
      setGroups(json.groups);
      setOutlets(json.outlets ?? []);
      setError(null);
      return json.groups;
    } catch (err) {
      if (id !== reqId.current) return null;
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      reqId.current++;
    };
  }, [refresh]);

  return { groups, outlets, loading, error, refresh };
}
