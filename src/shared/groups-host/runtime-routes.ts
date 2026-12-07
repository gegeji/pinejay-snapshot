export const RUNTIME_CHANNELS = ['codex-oauth', 'codex-api-key', 'claude-oauth', 'claude-api-key'] as const;
export type RuntimeChannel = (typeof RUNTIME_CHANNELS)[number];
export type RuntimeName = 'codex' | 'claude';

export type RuntimeAuth = { mode: 'oauth' } | { mode: 'api-key'; outlet: string };

export interface RuntimeRoute {
  channel: RuntimeChannel;
  model: string;
  outlet?: string;
  serviceTier?: 'default' | 'fast';
}

export interface RuntimeRoutesConfig {
  defaultRoute: string;
  routes: Record<string, RuntimeRoute>;
}

export interface ResolvedRuntimeRoute {
  id: string;
  route: RuntimeRoute;
}

export type RuntimeRouteErrorReason =
  | 'missing-routes'
  | 'invalid-default-route'
  | 'unknown-route'
  | 'invalid-route-id'
  | 'unsupported-channel'
  | 'unsupported-runtime'
  | 'missing-model'
  | 'invalid-service-tier'
  | 'missing-api-outlet'
  | 'unexpected-api-outlet'
  | 'unknown-api-outlet'
  | 'incompatible-api-outlet';

export class RuntimeRouteConfigurationError extends Error {
  constructor(
    readonly reason: RuntimeRouteErrorReason,
    message: string,
    readonly routeId?: string,
    readonly runtime?: string,
  ) {
    super(message);
    this.name = 'RuntimeRouteConfigurationError';
  }
}

export interface RuntimeRouteProblem {
  reason: RuntimeRouteErrorReason;
  routeId: string | null;
}

export function runtimeRouteProblem(error: RuntimeRouteConfigurationError): RuntimeRouteProblem {
  return { reason: error.reason, routeId: error.routeId ?? null };
}

export function channelRuntime(channel: RuntimeChannel): RuntimeName {
  return channel.startsWith('codex-') ? 'codex' : 'claude';
}

export function routeAuth(route: RuntimeRoute): RuntimeAuth {
  return route.channel.endsWith('-api-key') ? { mode: 'api-key', outlet: route.outlet ?? '' } : { mode: 'oauth' };
}

export function channelOf(runtime: RuntimeName, mode: RuntimeAuth['mode']): RuntimeChannel {
  return `${runtime}-${mode}` as RuntimeChannel;
}

export function isRuntimeChannel(value: unknown): value is RuntimeChannel {
  return typeof value === 'string' && (RUNTIME_CHANNELS as readonly string[]).includes(value);
}

const ROUTE_ID_RE = /^[a-z][a-z0-9_-]*$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized === '' ? null : normalized;
}

function validateRoute(routeId: string, raw: unknown): RuntimeRoute {
  if (!ROUTE_ID_RE.test(routeId)) {
    throw new RuntimeRouteConfigurationError(
      'invalid-route-id',
      `Runtime route id must match ${ROUTE_ID_RE}: ${routeId}`,
      routeId,
    );
  }
  const channel = isObject(raw) ? nonBlank(raw.channel)?.toLowerCase() : null;
  if (!isObject(raw) || !isRuntimeChannel(channel)) {
    throw new RuntimeRouteConfigurationError(
      'unsupported-channel',
      `Runtime route '${routeId}' channel must be one of ${RUNTIME_CHANNELS.join(', ')}`,
      routeId,
    );
  }
  const runtime = channelRuntime(channel);

  const model = nonBlank(raw.model);
  if (!model) {
    throw new RuntimeRouteConfigurationError(
      'missing-model',
      `Runtime route '${routeId}' requires an explicit model`,
      routeId,
      runtime,
    );
  }

  const serviceTier = raw.serviceTier;
  if (serviceTier !== undefined && (runtime !== 'codex' || (serviceTier !== 'default' && serviceTier !== 'fast'))) {
    throw new RuntimeRouteConfigurationError(
      'invalid-service-tier',
      'serviceTier requires a Codex channel and default or fast',
      routeId,
      runtime,
    );
  }
  const speed: Pick<RuntimeRoute, 'serviceTier'> = serviceTier === undefined ? {} : { serviceTier };

  const outlet = nonBlank(raw.outlet);
  if (!channel.endsWith('-api-key')) {
    if (raw.outlet !== undefined) {
      throw new RuntimeRouteConfigurationError(
        'unexpected-api-outlet',
        `Runtime route '${routeId}' names an outlet but its channel ${channel} does not use an API key`,
        routeId,
        runtime,
      );
    }
    return { channel, model, ...speed };
  }
  if (!outlet) {
    throw new RuntimeRouteConfigurationError(
      'missing-api-outlet',
      `Runtime route '${routeId}' channel ${channel} requires an outlet`,
      routeId,
      runtime,
    );
  }
  return { channel, model, outlet, ...speed };
}

export function parseRuntimeRoutesConfig(raw: unknown): RuntimeRoutesConfig {
  if (!isObject(raw) || !isObject(raw.routes)) {
    throw new RuntimeRouteConfigurationError('missing-routes', 'Agent group has no explicit runtime routes');
  }
  const defaultRoute = nonBlank(raw.defaultRoute);
  if (!defaultRoute) {
    throw new RuntimeRouteConfigurationError('invalid-default-route', 'Runtime routes require defaultRoute');
  }

  const routes: Record<string, RuntimeRoute> = {};
  for (const [routeId, route] of Object.entries(raw.routes)) {
    routes[routeId] = validateRoute(routeId, route);
  }
  if (!routes[defaultRoute]) {
    throw new RuntimeRouteConfigurationError(
      'invalid-default-route',
      `Default runtime route '${defaultRoute}' is not defined`,
      defaultRoute,
    );
  }
  return { defaultRoute, routes };
}

export function resolveRuntimeRoute(raw: unknown, requestedRouteId?: string | null): ResolvedRuntimeRoute {
  const config = parseRuntimeRoutesConfig(raw);
  const id = nonBlank(requestedRouteId) ?? config.defaultRoute;
  const route = config.routes[id];
  if (!route) {
    throw new RuntimeRouteConfigurationError('unknown-route', `Runtime route '${id}' is not defined`, id);
  }
  return { id, route };
}

export function runtimeRouteIdForRuntime(raw: unknown, runtime: string): string {
  const config = parseRuntimeRoutesConfig(raw);
  const normalized = runtime.trim().toLowerCase();
  const found = Object.entries(config.routes).find(([, route]) => channelRuntime(route.channel) === normalized);
  if (!found) {
    throw new RuntimeRouteConfigurationError(
      'unknown-route',
      `No configured runtime route uses '${normalized}'`,
      undefined,
      normalized,
    );
  }
  return found[0];
}

export function serializeRuntimeRoutesConfig(raw: unknown): string {
  return JSON.stringify(parseRuntimeRoutesConfig(raw));
}

export function primaryRuntimeRoutes(route: RuntimeRoute): RuntimeRoutesConfig {
  return parseRuntimeRoutesConfig({ defaultRoute: 'primary', routes: { primary: route } });
}

export function applyRuntimeRouteToConfig(
  config: {
    provider?: string;
    model?: string;
    codexServiceTier?: 'default' | 'fast';
  },
  resolved: ResolvedRuntimeRoute,
): void {
  const { route } = resolved;
  const runtime = channelRuntime(route.channel);
  config.provider = runtime;
  config.model = route.model;
  config.codexServiceTier = runtime === 'codex' ? (route.serviceTier ?? 'default') : undefined;
}
