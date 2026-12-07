import { RUNTIME_CHANNELS, type GroupConfigView, type RuntimeChannel } from '../../../hooks/useGroupConfigs';

export const REDACTED = '<redacted>';

const ROUTE_ID_RE = /^[a-z][a-z0-9_-]*$/;
const VAR_REF_RE = /^\$\{[A-Z_][A-Z0-9_]*\}$/;

export const EFFORT_OPTIONS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const CLI_SCOPE_OPTIONS = ['disabled', 'group', 'global'] as const;

export interface RouteDraft {
  key: string;
  id: string;
  channel: RuntimeChannel | '';
  model: string;
  outlet: string;
  serviceTier?: 'default' | 'fast';
}

export interface PairDraft {
  key: string;
  name: string;
  value: string;
}

export interface McpDraft {
  key: string;
  name: string;
  transport: 'command' | 'url';
  command: string;
  args: string[];
  url: string;
  env: PairDraft[];
  headers: PairDraft[];
  storedType?: string;
  extra: Record<string, unknown>;
}

const HTTP_TYPES: ReadonlySet<string> = new Set(['http', 'streamableHttp', 'streamable-http']);

export interface MountDraft {
  key: string;
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

export interface ConfigDraft {
  name: string;
  assistantName: string;
  imageTag: string;
  effort: string | null;
  maxMessages: string;
  cliScope: string;
  defaultRouteKey: string | null;
  routes: RouteDraft[];
  skillsMode: 'all' | 'list';
  skills: string[];
  packagesApt: string[];
  packagesNpm: string[];
  mcp: McpDraft[];
  mounts: MountDraft[];
  skillUsageRetentionDays: string;
  agentlyMailEnabled: boolean;
}

export type ChangeField =
  | 'name'
  | 'assistantName'
  | 'imageTag'
  | 'effort'
  | 'maxMessagesPerPrompt'
  | 'cliScope'
  | 'runtimeRoutes'
  | 'skills'
  | 'packagesApt'
  | 'packagesNpm'
  | 'mcpServers'
  | 'additionalMounts'
  | 'skillUsageRetentionDays'
  | 'agentlyMailEnabled';

export const SENSITIVE_FIELDS: ReadonlySet<ChangeField> = new Set(['runtimeRoutes', 'mcpServers', 'additionalMounts']);

let keySeq = 0;
export function newKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}-${keySeq}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pairs(value: unknown, prefix: string): PairDraft[] {
  if (!isRecord(value)) return [];
  return Object.entries(value).map(([name, v]) => ({ key: newKey(prefix), name, value: String(v) }));
}

export function draftFromView(view: GroupConfigView): ConfigDraft {
  const c = view.container;
  const f = view.flags;
  const routes: RouteDraft[] = c.runtimeRoutes
    ? Object.entries(c.runtimeRoutes.routes).map(([id, route]) => ({
        key: newKey('route'),
        id,
        channel: route.channel,
        model: route.model,
        serviceTier: route.serviceTier,
        outlet: route.outlet ?? '',
      }))
    : [];
  const defaultRouteKey = routes.find((route) => route.id === c.runtimeRoutes?.defaultRoute)?.key ?? null;
  const mcp: McpDraft[] = Object.entries(c.mcpServers).map(([name, raw]) => {
    const record = isRecord(raw) ? raw : {};
    const { type, command, args, url, env, headers, ...extra } = record;
    return {
      key: newKey('mcp'),
      name,
      transport: typeof url === 'string' && typeof command !== 'string' ? 'url' : 'command',
      ...(typeof type === 'string' ? { storedType: type } : {}),
      command: typeof command === 'string' ? command : '',
      args: Array.isArray(args) ? args.map(String) : [],
      url: typeof url === 'string' ? url : '',
      env: pairs(env, 'env'),
      headers: pairs(headers, 'header'),
      extra,
    };
  });
  return {
    name: view.name,
    assistantName: c.assistantName ?? '',
    imageTag: c.imageTag ?? '',
    effort: c.effort,
    maxMessages: c.maxMessagesPerPrompt === null ? '' : String(c.maxMessagesPerPrompt),
    cliScope: c.cliScope,
    defaultRouteKey,
    routes,
    skillsMode: c.skills === 'all' ? 'all' : 'list',
    skills: c.skills === 'all' ? [] : [...c.skills],
    packagesApt: [...c.packagesApt],
    packagesNpm: [...c.packagesNpm],
    mcp,
    mounts: c.additionalMounts.map((mount) => ({ key: newKey('mount'), ...mount })),
    skillUsageRetentionDays: f.skillUsageRetentionDays === null ? '' : String(f.skillUsageRetentionDays),
    agentlyMailEnabled: f.agentlyMailEnabled,
  };
}

function nullableText(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function intOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

export function routesWire(draft: ConfigDraft): unknown {
  const routes: Record<string, unknown> = {};
  for (const route of draft.routes) {
    routes[route.id.trim()] = {
      channel: route.channel,
      model: route.model.trim(),
      ...(isApiKeyChannel(route.channel) ? { outlet: route.outlet.trim() } : {}),
      ...(route.channel.startsWith('codex-') && route.serviceTier !== undefined
        ? { serviceTier: route.serviceTier }
        : {}),
    };
  }
  const defaultRoute = draft.routes.find((route) => route.key === draft.defaultRouteKey)?.id.trim() ?? '';
  return { defaultRoute, routes };
}

function pairsWire(list: PairDraft[]): Record<string, string> | undefined {
  if (!list.length) return undefined;
  return Object.fromEntries(list.map((pair) => [pair.name.trim(), pair.value]));
}

export function mcpWire(draft: ConfigDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const server of draft.mcp) {
    const entry: Record<string, unknown> = { ...server.extra };
    if (server.transport === 'command') {
      if (server.storedType === 'stdio') entry.type = 'stdio';
      entry.command = server.command.trim();
      if (server.args.length) entry.args = server.args;
      const env = pairsWire(server.env);
      if (env) entry.env = env;
    } else {
      entry.type = server.storedType && HTTP_TYPES.has(server.storedType) ? server.storedType : 'http';
      entry.url = server.url.trim();
      const headers = pairsWire(server.headers);
      if (headers) entry.headers = headers;
    }
    out[server.name.trim()] = entry;
  }
  return out;
}

function mountsWire(draft: ConfigDraft): unknown[] {
  return draft.mounts.map((mount) => ({
    hostPath: mount.hostPath.trim(),
    containerPath: mount.containerPath.trim(),
    readonly: mount.readonly,
  }));
}

export function wireValues(draft: ConfigDraft): Record<ChangeField, unknown> {
  return {
    name: draft.name.trim(),
    assistantName: nullableText(draft.assistantName),
    imageTag: nullableText(draft.imageTag),
    effort: draft.effort,
    maxMessagesPerPrompt: intOrNull(draft.maxMessages),
    cliScope: draft.cliScope,
    runtimeRoutes: routesWire(draft),
    skills: draft.skillsMode === 'all' ? 'all' : draft.skills,
    packagesApt: draft.packagesApt,
    packagesNpm: draft.packagesNpm,
    mcpServers: mcpWire(draft),
    additionalMounts: mountsWire(draft),
    skillUsageRetentionDays: intOrNull(draft.skillUsageRetentionDays),
    agentlyMailEnabled: draft.agentlyMailEnabled,
  };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

const FIELD_ORDER: ChangeField[] = [
  'runtimeRoutes',
  'name',
  'assistantName',
  'effort',
  'maxMessagesPerPrompt',
  'cliScope',
  'imageTag',
  'agentlyMailEnabled',
  'skillUsageRetentionDays',
  'skills',
  'packagesApt',
  'packagesNpm',
  'mcpServers',
  'additionalMounts',
];

export function changedFields(base: ConfigDraft, draft: ConfigDraft): ChangeField[] {
  const before = wireValues(base);
  const after = wireValues(draft);
  return FIELD_ORDER.filter((field) => stable(before[field]) !== stable(after[field]));
}

export function savePayload(base: ConfigDraft, draft: ConfigDraft): Record<string, unknown> {
  const after = wireValues(draft);
  return Object.fromEntries(changedFields(base, draft).map((field) => [field, after[field]]));
}

export type FieldProblem =
  | 'required'
  | 'tooLong'
  | 'positiveInteger'
  | 'nonNegativeInteger'
  | 'routeId'
  | 'routeIdRepeated'
  | 'channel'
  | 'outletRequired'
  | 'defaultRoute'
  | 'mcpNameRepeated'
  | 'varReference';

export interface FieldError {
  problem?: FieldProblem;
  raw?: string;
}

function routeBase(route: RouteDraft): string {
  return `runtimeRoutes.routes.${route.id.trim() || route.key}`;
}

export function routeFieldPath(route: RouteDraft, part: 'id' | 'channel' | 'model' | 'outlet'): string {
  return part === 'id' ? `${routeBase(route)}` : `${routeBase(route)}.${part}`;
}

export function isApiKeyChannel(channel: RuntimeChannel | ''): boolean {
  return channel.endsWith('-api-key');
}

export function mcpFieldPath(server: McpDraft, part: string): string {
  return `mcpServers.${server.name.trim() || server.key}.${part}`;
}

export function validateDraft(draft: ConfigDraft): Record<string, FieldError> {
  const errors: Record<string, FieldError> = {};
  const set = (path: string, problem: FieldProblem) => {
    if (!errors[path]) errors[path] = { problem };
  };

  if (draft.name.trim() === '') set('name', 'required');
  else if (draft.name.trim().length > 200) set('name', 'tooLong');

  const max = intOrNull(draft.maxMessages);
  if (max !== null && (Number.isNaN(max) || max <= 0)) set('maxMessagesPerPrompt', 'positiveInteger');

  const retention = intOrNull(draft.skillUsageRetentionDays);
  if (retention !== null && Number.isNaN(retention)) set('skillUsageRetentionDays', 'nonNegativeInteger');

  if (draft.routes.length > 0) {
    const seen = new Set<string>();
    for (const route of draft.routes) {
      const id = route.id.trim();
      if (!ROUTE_ID_RE.test(id)) set(routeFieldPath(route, 'id'), 'routeId');
      else if (seen.has(id)) set(routeFieldPath(route, 'id'), 'routeIdRepeated');
      seen.add(id);
      if (!(RUNTIME_CHANNELS as readonly string[]).includes(route.channel))
        set(routeFieldPath(route, 'channel'), 'channel');
      if (route.model.trim() === '') set(routeFieldPath(route, 'model'), 'required');
      if (isApiKeyChannel(route.channel) && route.outlet.trim() === '')
        set(routeFieldPath(route, 'outlet'), 'outletRequired');
    }
    if (!draft.routes.some((route) => route.key === draft.defaultRouteKey)) set('runtimeRoutes', 'defaultRoute');
  }

  const names = new Set<string>();
  for (const server of draft.mcp) {
    const name = server.name.trim();
    if (name === '') set(mcpFieldPath(server, 'name'), 'required');
    else if (names.has(name)) set(mcpFieldPath(server, 'name'), 'mcpNameRepeated');
    names.add(name);
    if (server.transport === 'command' && server.command.trim() === '')
      set(mcpFieldPath(server, 'command'), 'required');
    if (server.transport === 'url' && server.url.trim() === '') set(mcpFieldPath(server, 'url'), 'required');
    const kind = server.transport === 'command' ? 'env' : 'headers';
    for (const pair of server.transport === 'command' ? server.env : server.headers) {
      const path = mcpFieldPath(server, `${kind}.${pair.name.trim() || pair.key}`);
      if (pair.name.trim() === '') set(path, 'required');
      else if (pair.value !== REDACTED && !VAR_REF_RE.test(pair.value)) set(path, 'varReference');
    }
  }

  draft.mounts.forEach((mount, index) => {
    if (mount.hostPath.trim() === '') set(`additionalMounts.${index}.hostPath`, 'required');
  });

  return errors;
}
