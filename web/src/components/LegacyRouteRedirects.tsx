import { Navigate, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { agentRunPath, agentSessionPath, agentsPath, groupConfigPath } from '../lib/links';
import { useSnapshotV2 } from '../hooks/useSnapshotV2';
import { sessionDrawerUrl, useFetchJson, type SessionDrawerData } from '../hooks/useSessionDetail';
import { isBackgroundSession } from '../pages/agents/agentsModel';
import { ContentSkeleton } from './ShellSkeleton';

export function SessionsRedirect() {
  const params = useParams();
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const sessionId = params.sessionId ?? query.get('session');
  const snapshot = useSnapshotV2();
  const listed = sessionId ? snapshot.data?.entities.sessions.find((row) => row.id === sessionId) : undefined;
  const lookup = Boolean(sessionId) && !listed && !snapshot.loading;
  const drawer = useFetchJson<SessionDrawerData>(lookup && sessionId ? sessionDrawerUrl(sessionId) : null);
  if (!sessionId) return <Navigate to={agentsPath()} replace />;
  const known = listed ?? drawer.data?.session ?? null;
  if (!known) {
    if (drawer.data || drawer.error) return <Navigate to={agentsPath()} replace />;
    return <ContentSkeleton />;
  }
  if (isBackgroundSession({ channelType: known.channelType ?? null })) {
    return <Navigate to={agentRunPath(known.agentGroupId, sessionId)} replace />;
  }
  const tab = query.get('tab');
  const target = agentSessionPath(known.agentGroupId, sessionId, {
    tab: tab === 'transcript' || tab === 'activity' || tab === 'usage' ? tab : undefined,
    issueKey: query.get('issue') ?? undefined,
    messageId: query.get('messageId') ?? undefined,
  });
  return <Navigate to={target} replace />;
}

export function GroupConfigRedirect() {
  const [params] = useSearchParams();
  const group = params.get('group');
  return <Navigate to={group ? groupConfigPath(group) : '/groups'} replace />;
}

function PathIdRedirect({ to }: { to: (id: string) => string }) {
  const { id = '' } = useParams();
  const location = useLocation();
  return <Navigate to={`${to(encodeURIComponent(id))}${location.search}`} replace />;
}

export function ClarificationDetailRedirect() {
  return <PathIdRedirect to={(id) => `/m/chronicle/clarifications/${id}`} />;
}

export function ModulePathRedirect({ from, to }: { from: string; to: string }) {
  const location = useLocation();
  const rest = location.pathname.startsWith(from) ? location.pathname.slice(from.length) : '';
  return <Navigate to={`${to}${rest}${location.search}${location.hash}`} replace />;
}
