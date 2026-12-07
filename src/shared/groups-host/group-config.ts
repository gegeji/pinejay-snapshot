import type { Session } from '../types.js';

import { getCurrentGroupConfig } from './config-revisions.js';
import type { ContainerConfig } from './group-config-contract.js';
import { channelRuntime, resolveRuntimeRoute, type ResolvedRuntimeRoute } from './runtime-routes.js';

export function getGroupConfig(agentGroupId: string): ContainerConfig | null {
  return getCurrentGroupConfig(agentGroupId)?.config ?? null;
}

export function resolveSessionRoute(
  session: Pick<Session, 'agent_group_id' | 'runtime_route_id'>,
): ResolvedRuntimeRoute {
  return resolveRuntimeRoute(getGroupConfig(session.agent_group_id)?.runtimeRoutes, session.runtime_route_id);
}

type SessionRouteRef = Pick<Session, 'agent_group_id' | 'runtime_route_id'>;

export function sessionRouteOrNull(session: SessionRouteRef): { runtime: string; model: string } | null {
  try {
    const { route } = resolveSessionRoute(session);
    return { runtime: channelRuntime(route.channel), model: route.model };
  } catch {
    return null;
  }
}

export function pinnedSessionRuntime(session: SessionRouteRef): string | null {
  return session.runtime_route_id ? (sessionRouteOrNull(session)?.runtime ?? null) : null;
}
