import { useMemo } from 'react';
import { useSnapshotV2 } from './useSnapshotV2';

export function shortId(s: string | null | undefined): string {
  if (!s) return '';
  return s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s;
}

export interface EntityNames {
  agentGroupName: (id: string | null | undefined) => string | null;
  sessionName: (id: string | null | undefined) => string | null;
  taskName: (id: string | null | undefined) => string | null;
}

export function useEntityNames(): EntityNames {
  const snap = useSnapshotV2();
  const agentGroups = snap.data?.entities.agentGroups ?? [];
  const sessions = snap.data?.entities.sessions ?? [];
  const taskLabels = snap.data?.taskLabels;

  const agMap = useMemo(() => new Map(agentGroups.map((g) => [g.id, g.name])), [agentGroups]);
  const sessMap = useMemo(() => new Map(sessions.map((s) => [s.id, s.displayName || shortId(s.id)])), [sessions]);

  return useMemo(
    () => ({
      agentGroupName: (id) => (id ? (agMap.get(id) ?? shortId(id)) : null),
      sessionName: (id) => (id ? (sessMap.get(id) ?? shortId(id)) : null),
      taskName: (id) => (id ? (taskLabels?.[id] ?? shortId(id)) : null),
    }),
    [agMap, sessMap, taskLabels],
  );
}
