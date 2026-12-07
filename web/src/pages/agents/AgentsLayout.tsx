import { useMemo } from 'react';
import { Navigate, Outlet, useLocation, useParams } from 'react-router-dom';
import { useMessage } from '../../i18n';
import { useSnapshotV2 } from '../../hooks/useSnapshotV2';
import { useIssues } from '../../hooks/useIssues';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { cn } from '../../lib/cn';
import { agentPath, agentRunsPath, agentSessionPath } from '../../lib/links';
import { EmptyState, Skeleton } from '../../components/ui/Notice';
import { AgentsNav } from './AgentsNav';
import { agentTarget, buildNavAgents, splitSections, type NavAgent } from './agentsModel';

function useNavAgents(): { agents: NavAgent[]; loading: boolean; error: Error | null; refresh: () => void } {
  const snapshot = useSnapshotV2();
  const data = snapshot.data;
  const agents = useMemo(() => {
    if (!data) return [];
    const taskGroups = new Set(Object.values(data.taskRefs ?? {}).map((ref) => ref.agentGroupId));
    return buildNavAgents(data.entities.agentGroups, data.entities.sessions, taskGroups);
  }, [data]);
  return {
    agents,
    loading: snapshot.loading,
    error: snapshot.error ? new Error(String(snapshot.error)) : null,
    refresh: () => void snapshot.refresh(),
  };
}

export default function AgentsLayout() {
  const params = useParams();
  const location = useLocation();
  const nav = useNavAgents();
  const issues = useIssues({ states: ['firing'], pollMs: 15000 });
  const firingGroups = useMemo(
    () =>
      new Set(
        issues.issues.flatMap((issue) =>
          issue.activeAgentGroupIds?.length ? issue.activeAgentGroupIds : issue.affectedAgentGroupIds,
        ),
      ),
    [issues.issues],
  );
  const groupId = params.groupId ?? null;
  const atList = groupId === null;
  const current = {
    groupId,
    sessionId: params.sessionId ?? null,
    runs: /^\/agents\/[^/]+\/runs(\/|$)/.test(location.pathname),
  };

  return (
    <div className="flex min-h-full min-w-0 flex-1 bg-canvas md:h-full" data-agents-workbench>
      <AgentsNav
        agents={nav.agents}
        firingGroups={firingGroups}
        current={current}
        loading={nav.loading}
        error={nav.error}
        onRetry={nav.refresh}
        className={cn('max-md:w-full', !atList && 'max-md:hidden')}
      />
      <div className={cn('flex min-w-0 flex-1 flex-col md:h-full', atList && 'max-md:hidden')}>
        <Outlet />
      </div>
    </div>
  );
}

export function AgentsIndex() {
  const m = useMessage();
  const narrow = useNarrowScreen();
  const nav = useNavAgents();
  if (narrow) return null;
  if (nav.loading && nav.agents.length === 0)
    return <Skeleton label={m({ key: 'agents.nav.loading', params: {} })} className="p-[32px]" />;
  const first = splitSections(nav.agents).recent[0] ?? splitSections(nav.agents).older[0];
  if (!first) return <EmptyState title={m({ key: 'agents.nav.empty', params: {} })} />;
  return <Navigate to={agentPath(first.id)} replace />;
}

export function AgentHome() {
  const m = useMessage();
  const { groupId = '' } = useParams();
  const nav = useNavAgents();
  const agent = nav.agents.find((row) => row.id === groupId);
  if (!agent) {
    if (nav.loading) return <Skeleton label={m({ key: 'agents.nav.loading', params: {} })} className="p-[32px]" />;
    return <Navigate to={agentRunsPath(groupId)} replace />;
  }
  const target = agentTarget(agent);
  return (
    <Navigate
      to={target.kind === 'conversation' ? agentSessionPath(groupId, target.sessionId) : agentRunsPath(groupId)}
      replace
    />
  );
}
