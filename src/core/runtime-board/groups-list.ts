import { getAgentGroupDependencies, getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import {
  channelRuntime,
  parseRuntimeRoutesConfig,
  RuntimeRouteConfigurationError,
  runtimeRouteProblem,
  type RuntimeRouteProblem,
} from '../../shared/groups-host/runtime-routes.js';
import { classifyGroupCategory, type GroupCategory } from './group-category.js';

export interface GroupModelRoute {
  provider: string;
  model: string | null;
}

export interface GroupListItem {
  agentGroupId: string;
  name: string;
  folder: string;
  createdAt: string;
  provider: string;
  modelRoutes: GroupModelRoute[];
  routeError: RuntimeRouteProblem | null;
  effort: string | null;
  hasConfigRow: boolean;
  boundChannels: number;
  sessions: number;
  activeSessions: number;
  lastActive: string | null;
  archivedAt: string | null;
  category: GroupCategory;
}

export interface QueryGroupsListOptions {
  includeArchived?: boolean;
}

function modelRoutes(config: ReturnType<typeof getGroupConfig>): {
  routes: GroupModelRoute[];
  error: RuntimeRouteProblem | null;
} {
  if (!config?.runtimeRoutes) return { routes: [], error: null };
  let routes;
  try {
    routes = parseRuntimeRoutesConfig(config.runtimeRoutes);
  } catch (err) {
    if (err instanceof RuntimeRouteConfigurationError) return { routes: [], error: runtimeRouteProblem(err) };
    throw err;
  }
  const ordered = [routes.defaultRoute, ...Object.keys(routes.routes).filter((id) => id !== routes.defaultRoute)];
  return {
    routes: ordered.map((routeId) => ({
      provider: channelRuntime(routes.routes[routeId].channel),
      model: routes.routes[routeId].model,
    })),
    error: null,
  };
}

export function queryGroupsList(options: QueryGroupsListOptions = {}): { groups: GroupListItem[] } {
  const includeArchived = options.includeArchived ?? false;
  const groups = getAllAgentGroups()
    .filter((g) => includeArchived || g.archived_at == null)
    .map((g) => {
      const config = getGroupConfig(g.id);
      const deps = getAgentGroupDependencies(g.id);
      const { routes, error: routeError } = modelRoutes(config);
      const provider = routes[0]?.provider ?? 'unconfigured';
      return {
        agentGroupId: g.id,
        name: g.name,
        folder: g.folder,
        createdAt: g.created_at,
        provider,
        modelRoutes: routes,
        routeError,
        effort: config?.effort ?? null,
        hasConfigRow: config !== null,
        boundChannels: deps.boundChannels,
        sessions: deps.sessions,
        activeSessions: deps.activeSessions,
        lastActive: deps.lastActive,
        archivedAt: g.archived_at ?? null,
        category: classifyGroupCategory(g.folder),
      };
    });
  return { groups };
}
