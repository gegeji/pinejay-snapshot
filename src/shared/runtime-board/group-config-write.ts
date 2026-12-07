import { validateMount } from '../mount-security/index.js';
import { EFFORT_VALUES, validateMcpServerConfig } from '../groups-host/group-config-contract.js';
import {
  RuntimeRouteConfigurationError,
  parseRuntimeRoutesConfig,
  type RuntimeRoutesConfig,
} from '../groups-host/runtime-routes.js';
import { setAgentGroupImageTag } from '../db/agent-group-images.js';
import { updateAgentGroup } from '../db/agent-groups.js';
import { setAgentGroupConfigFlags } from '../groups-host/config-flags.js';
import { getCurrentGroupConfigRevisionId } from '../groups-host/config-revisions.js';
import {
  saveGroupConfig,
  writeGroupHostFieldsGuarded,
  type GroupConfigPatch,
} from '../groups-host/group-config-save.js';
import type { McpServerConfig } from '../groups-host/group-config-contract.js';
import {
  MCP_REDACTED,
  isEnvReference,
  mcpSecretMaps,
  type GroupConfigMountView,
  type GroupConfigView,
} from '../../core/runtime-board/group-config-read.js';

const CLI_SCOPE_VALUES = new Set(['disabled', 'group', 'global']);

export interface NormalizedGroupConfigWrite {
  scalars: {
    effort?: string | null;
    image_tag?: string | null;
    assistant_name?: string | null;
    max_messages_per_prompt?: number | null;
    cli_scope?: string;
  };
  json: {
    skills?: string[] | 'all';
    mcp_tools?: string[] | null;
    mcp_servers?: Record<string, unknown>;
    packages_apt?: string[];
    packages_npm?: string[];
    additional_mounts?: GroupConfigMountView[];
  };
  group: { name?: string };
  flags: {
    skill_usage_retention_days?: number;
    agently_mail_enabled?: number;
  };
  runtimeRoutes?: RuntimeRoutesConfig;
}

export type GroupConfigValidationResult =
  { ok: true; value: NormalizedGroupConfigWrite } | { ok: false; error: string; field?: string };

export type MountValidator = typeof validateMount;

function fail(error: string, field?: string): { ok: false; error: string; field?: string } {
  return field === undefined ? { ok: false, error } : { ok: false, error, field };
}

const ROUTE_ERROR_LEAF: Partial<Record<RuntimeRouteConfigurationError['reason'], string>> = {
  'invalid-route-id': '',
  'unsupported-channel': 'channel',
  'unsupported-runtime': 'channel',
  'missing-model': 'model',
  'invalid-service-tier': 'serviceTier',
  'missing-api-outlet': 'outlet',
  'unexpected-api-outlet': 'outlet',
  'unknown-api-outlet': 'outlet',
  'incompatible-api-outlet': 'outlet',
};

function runtimeRouteErrorField(error: unknown): string {
  if (!(error instanceof RuntimeRouteConfigurationError)) return 'runtimeRoutes';
  if (error.reason === 'missing-routes') return 'runtimeRoutes.routes';
  if (error.reason === 'invalid-default-route' || error.reason === 'unknown-route') return 'runtimeRoutes.defaultRoute';
  const leaf = ROUTE_ERROR_LEAF[error.reason];
  if (error.routeId === undefined || leaf === undefined) return 'runtimeRoutes';
  return leaf === '' ? `runtimeRoutes.routes.${error.routeId}` : `runtimeRoutes.routes.${error.routeId}.${leaf}`;
}

function mcpErrorField(name: string, error: string): string {
  const base = `mcpServers.${name}`;
  const envKey = /env key "([^"]+)"/.exec(error);
  if (envKey) return `${base}.env.${envKey[1]}`;
  for (const leaf of ['url', 'headers', 'env', 'args', 'command', 'type'] as const) {
    if (error.includes(`].${leaf}`) || error.includes(` needs a ${leaf}`)) return `${base}.${leaf}`;
  }
  return base;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validateMcpEntry(name: string, entry: unknown): string | null {
  return validateMcpServerConfig(name, entry);
}

export function validateGroupConfigInput(
  raw: unknown,
  opts: { mountValidator?: MountValidator } = {},
): GroupConfigValidationResult {
  if (!isObject(raw)) return fail('config must be an object');
  const mountValidator = opts.mountValidator ?? validateMount;

  const out: NormalizedGroupConfigWrite = { scalars: {}, json: {}, group: {}, flags: {} };

  if ('runtimeRoutes' in raw) {
    try {
      out.runtimeRoutes = parseRuntimeRoutesConfig(raw.runtimeRoutes);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error), runtimeRouteErrorField(error));
    }
  }

  for (const key of ['model', 'authMode', 'provider', 'agentProvider'] as const) {
    if (key in raw) return fail(`${key} is set by a runtime route's channel; change runtimeRoutes instead`, key);
  }
  for (const [key, col] of [
    ['imageTag', 'image_tag'],
    ['assistantName', 'assistant_name'],
  ] as const) {
    if (key in raw) {
      const v = raw[key];
      if (v !== null && typeof v !== 'string') return fail(`${key} must be a string or null`, key);
      out.scalars[col] = v as string | null;
    }
  }
  if ('effort' in raw && raw.effort !== null) {
    if (typeof raw.effort !== 'string' || !EFFORT_VALUES.has(raw.effort))
      return fail(`effort must be one of ${[...EFFORT_VALUES].join(', ')}`, 'effort');
    out.scalars.effort = raw.effort;
  } else if ('effort' in raw) {
    out.scalars.effort = null;
  }
  if ('cliScope' in raw) {
    if (typeof raw.cliScope !== 'string' || !CLI_SCOPE_VALUES.has(raw.cliScope))
      return fail(`cliScope must be one of ${[...CLI_SCOPE_VALUES].join(', ')}`, 'cliScope');
    out.scalars.cli_scope = raw.cliScope;
  }
  if ('maxMessagesPerPrompt' in raw && raw.maxMessagesPerPrompt !== null) {
    const n = raw.maxMessagesPerPrompt;
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0)
      return fail('maxMessagesPerPrompt must be a positive integer', 'maxMessagesPerPrompt');
    out.scalars.max_messages_per_prompt = n;
  } else if ('maxMessagesPerPrompt' in raw) {
    out.scalars.max_messages_per_prompt = null;
  }

  if ('skills' in raw) {
    if (raw.skills !== 'all' && !isStringArray(raw.skills)) return fail("skills must be 'all' or a string[]", 'skills');
    if (Array.isArray(raw.skills) && raw.skills.some((s) => s.trim() === ''))
      return fail('skills entries must be non-empty', 'skills');
    out.json.skills = raw.skills as string[] | 'all';
  }
  if ('mcpTools' in raw) {
    if (raw.mcpTools !== null && !isStringArray(raw.mcpTools))
      return fail('mcpTools must be a string[] or null', 'mcpTools');
    if (Array.isArray(raw.mcpTools) && raw.mcpTools.some((tool) => tool.trim() === '')) {
      return fail('mcpTools entries must be non-empty', 'mcpTools');
    }
    if (Array.isArray(raw.mcpTools) && new Set(raw.mcpTools).size !== raw.mcpTools.length) {
      return fail('mcpTools entries must not repeat', 'mcpTools');
    }
    out.json.mcp_tools = raw.mcpTools as string[] | null;
  }
  for (const [key, col] of [
    ['packagesApt', 'packages_apt'],
    ['packagesNpm', 'packages_npm'],
  ] as const) {
    if (key in raw) {
      if (!isStringArray(raw[key])) return fail(`${key} must be a string[]`, key);
      out.json[col] = raw[key] as string[];
    }
  }
  if ('mcpServers' in raw) {
    if (!isObject(raw.mcpServers)) return fail('mcpServers must be an object', 'mcpServers');
    for (const [name, entry] of Object.entries(raw.mcpServers)) {
      const err = validateMcpEntry(name, entry);
      if (err) return fail(err, mcpErrorField(name, err));
    }
    out.json.mcp_servers = raw.mcpServers;
  }
  if ('additionalMounts' in raw) {
    if (!Array.isArray(raw.additionalMounts)) return fail('additionalMounts must be an array', 'additionalMounts');
    const mounts: GroupConfigMountView[] = [];
    for (const [i, m] of raw.additionalMounts.entries()) {
      if (!isObject(m) || typeof m.hostPath !== 'string' || m.hostPath === '')
        return fail(`additionalMounts[${i}].hostPath must be a non-empty string`, `additionalMounts.${i}.hostPath`);
      if (m.containerPath !== undefined && typeof m.containerPath !== 'string')
        return fail(`additionalMounts[${i}].containerPath must be a string`, `additionalMounts.${i}.containerPath`);
      if (m.readonly !== undefined && typeof m.readonly !== 'boolean')
        return fail(`additionalMounts[${i}].readonly must be a boolean`, `additionalMounts.${i}.readonly`);
      const check = mountValidator({
        hostPath: m.hostPath,
        containerPath: typeof m.containerPath === 'string' ? m.containerPath : undefined,
        readonly: m.readonly as boolean | undefined,
      });
      if (!check.allowed) return fail(`mount rejected: ${check.reason}`, `additionalMounts.${i}.hostPath`);
      mounts.push({
        hostPath: m.hostPath,
        containerPath:
          typeof m.containerPath === 'string' && m.containerPath !== '' ? m.containerPath : basename(m.hostPath),
        readonly: m.readonly !== false,
      });
    }
    out.json.additional_mounts = mounts;
  }

  if ('name' in raw) {
    if (typeof raw.name !== 'string' || raw.name.trim() === '') return fail('name must be a non-empty string', 'name');
    if (raw.name.length > 200) return fail('name must be at most 200 characters', 'name');
    out.group.name = raw.name;
  }
  if ('agentlyMailEnabled' in raw) {
    if (typeof raw.agentlyMailEnabled !== 'boolean')
      return fail('agentlyMailEnabled must be a boolean', 'agentlyMailEnabled');
    out.flags.agently_mail_enabled = raw.agentlyMailEnabled ? 1 : 0;
  }
  if ('skillUsageRetentionDays' in raw) {
    const n = raw.skillUsageRetentionDays;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0)
      return fail('skillUsageRetentionDays must be a non-negative integer', 'skillUsageRetentionDays');
    out.flags.skill_usage_retention_days = n;
  }

  return { ok: true, value: out };
}

function basename(p: string): string {
  const parts = p.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || p;
}

function mountsEqual(a: GroupConfigMountView[], b: GroupConfigMountView[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface GroupConfigConfirmChange {
  kind:
    | 'route-channel'
    | 'route-outlet'
    | 'route-added'
    | 'route-removed'
    | 'default-route'
    | 'mounts-added'
    | 'mounts-changed'
    | 'mcp-added'
    | 'mcp-removed'
    | 'mcp-changed';
  target: string;
  before?: unknown;
  after?: unknown;
}

function routeChanges(before: RuntimeRoutesConfig | null, after: RuntimeRoutesConfig): GroupConfigConfirmChange[] {
  const changes: GroupConfigConfirmChange[] = [];
  const old = before?.routes ?? {};
  for (const [id, route] of Object.entries(after.routes)) {
    const previous = old[id];
    if (!previous) {
      changes.push({ kind: 'route-added', target: id, after: route });
      continue;
    }
    if (previous.channel !== route.channel)
      changes.push({ kind: 'route-channel', target: id, before: previous.channel, after: route.channel });
    if ((previous.outlet ?? null) !== (route.outlet ?? null))
      changes.push({ kind: 'route-outlet', target: id, before: previous.outlet ?? null, after: route.outlet ?? null });
  }
  for (const [id, route] of Object.entries(old)) {
    if (!after.routes[id]) changes.push({ kind: 'route-removed', target: id, before: route });
  }
  if ((before?.defaultRoute ?? null) !== after.defaultRoute)
    changes.push({
      kind: 'default-route',
      target: after.defaultRoute,
      before: before?.defaultRoute ?? null,
      after: after.defaultRoute,
    });
  return changes;
}

export function computeGroupConfigConfirm(
  current: GroupConfigView,
  value: NormalizedGroupConfigWrite,
): { requiresConfirm: boolean; summary: string; changes: GroupConfigConfirmChange[] } {
  const summary: string[] = [];
  const changes: GroupConfigConfirmChange[] = [];

  if (value.runtimeRoutes !== undefined) {
    const routeDiff = routeChanges(current.container.runtimeRoutes, value.runtimeRoutes);
    if (routeDiff.length > 0) {
      changes.push(...routeDiff);
      summary.push(`运行路由变更:${[...new Set(routeDiff.map((c) => c.target))].join(', ')}`);
    }
  }

  if (
    value.json.additional_mounts !== undefined &&
    !mountsEqual(value.json.additional_mounts, current.container.additionalMounts)
  ) {
    const existing = new Set(current.container.additionalMounts.map((m) => `${m.hostPath}|${m.containerPath}`));
    const added = value.json.additional_mounts.filter((m) => !existing.has(`${m.hostPath}|${m.containerPath}`));
    if (added.length > 0) {
      summary.push(`扩大容器可见目录:${added.map((m) => `${m.hostPath}${m.readonly ? '(ro)' : '(rw)'}`).join(', ')}`);
      for (const mount of added) changes.push({ kind: 'mounts-added', target: mount.hostPath, after: mount });
    } else {
      summary.push('调整容器挂载配置');
      changes.push({
        kind: 'mounts-changed',
        target: 'additionalMounts',
        before: current.container.additionalMounts,
        after: value.json.additional_mounts,
      });
    }
  }

  if (
    value.json.mcp_servers !== undefined &&
    JSON.stringify(value.json.mcp_servers) !== JSON.stringify(current.container.mcpServers)
  ) {
    const before = current.container.mcpServers;
    const after = value.json.mcp_servers;
    const touched = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]),
    );
    summary.push(`MCP 服务变更:${touched.join(', ') || '配置'}`);
    for (const name of touched) {
      const kind = !(name in before) ? 'mcp-added' : !(name in after) ? 'mcp-removed' : 'mcp-changed';
      changes.push({ kind, target: name });
    }
  }

  return { requiresConfirm: changes.length > 0, summary: summary.join(';'), changes };
}

export function resolveMcpSecrets(
  value: NormalizedGroupConfigWrite,
  stored: Record<string, unknown>,
): { ok: true } | { ok: false; error: string; field: string } {
  const servers = value.json.mcp_servers;
  if (servers === undefined) return { ok: true };
  for (const [name, entry] of Object.entries(servers)) {
    const previous = stored[name];
    const previousMaps = new Map(mcpSecretMaps(previous));
    for (const [key, map] of mcpSecretMaps(entry)) {
      const old = previousMaps.get(key) ?? {};
      for (const [k, v] of Object.entries(map)) {
        if (typeof v !== 'string' || isEnvReference(v)) continue;
        const field = `mcpServers.${name}.${key}.${k}`;
        if (v === MCP_REDACTED) {
          if (typeof old[k] !== 'string')
            return { ok: false, error: `${field} has no stored value to keep; enter a \${VAR} reference`, field };
          map[k] = old[k];
          continue;
        }
        if (old[k] === v) continue;
        return { ok: false, error: `${field} must be a \${VAR} reference, not a literal value`, field };
      }
    }
  }
  return { ok: true };
}

export function groupConfigAuditSummary(current: GroupConfigView, value: NormalizedGroupConfigWrite): string {
  const fields: string[] = [];
  const c = current.container;
  const s = value.scalars;
  if (value.runtimeRoutes !== undefined && JSON.stringify(value.runtimeRoutes) !== JSON.stringify(c.runtimeRoutes))
    fields.push('runtimeRoutes');
  if (s.effort !== undefined && (s.effort ?? null) !== c.effort) fields.push('effort');
  if (s.image_tag !== undefined && (s.image_tag ?? null) !== c.imageTag) fields.push('imageTag');
  if (s.assistant_name !== undefined && (s.assistant_name ?? null) !== c.assistantName) fields.push('assistantName');
  if (s.max_messages_per_prompt !== undefined && (s.max_messages_per_prompt ?? null) !== c.maxMessagesPerPrompt)
    fields.push('maxMessagesPerPrompt');
  if (s.cli_scope !== undefined && s.cli_scope !== c.cliScope) fields.push('cliScope');
  if (value.json.skills !== undefined && JSON.stringify(value.json.skills) !== JSON.stringify(c.skills))
    fields.push('skills');
  if (value.json.mcp_tools !== undefined && JSON.stringify(value.json.mcp_tools) !== JSON.stringify(c.mcpTools))
    fields.push('mcpTools');
  if (value.json.mcp_servers !== undefined && JSON.stringify(value.json.mcp_servers) !== JSON.stringify(c.mcpServers))
    fields.push('mcpServers');
  if (
    value.json.packages_apt !== undefined &&
    JSON.stringify(value.json.packages_apt) !== JSON.stringify(c.packagesApt)
  )
    fields.push('packagesApt');
  if (
    value.json.packages_npm !== undefined &&
    JSON.stringify(value.json.packages_npm) !== JSON.stringify(c.packagesNpm)
  )
    fields.push('packagesNpm');
  if (value.json.additional_mounts !== undefined && !mountsEqual(value.json.additional_mounts, c.additionalMounts))
    fields.push('additionalMounts');
  if (Object.keys(value.group).length > 0) fields.push(...Object.keys(value.group));
  if (Object.keys(value.flags).length > 0) fields.push(...Object.keys(value.flags));
  return fields.length > 0
    ? `group ${current.agentGroupId} config: ${fields.join(', ')}`
    : `group ${current.agentGroupId} config: no-op`;
}

export interface GroupConfigWriteActor {
  readonly actorId: string;
  readonly operationId?: string | null;
}

export interface GroupConfigWriteResult {
  revisionId: string | null;
  revisionNumber: number | null;
}

function formPatch(value: NormalizedGroupConfigWrite): GroupConfigPatch {
  const { scalars, json } = value;
  const patch: GroupConfigPatch = {
    runtimeRoutes: value.runtimeRoutes,
    effort: scalars.effort,
    cliScope: scalars.cli_scope as GroupConfigPatch['cliScope'],
    assistantName: scalars.assistant_name,
    maxMessagesPerPrompt: scalars.max_messages_per_prompt,
    skills: json.skills,
    mcpTools: json.mcp_tools,
    mcpServers: json.mcp_servers as Record<string, McpServerConfig> | undefined,
    packagesApt: json.packages_apt,
    packagesNpm: json.packages_npm,
    additionalMounts: json.additional_mounts,
  };
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as GroupConfigPatch;
}

export async function applyGroupConfigWrite(
  agentGroupId: string,
  value: NormalizedGroupConfigWrite,
  actor: GroupConfigWriteActor = { actorId: 'runtime-board' },
  expectedRevisionId?: string | null,
): Promise<GroupConfigWriteResult> {
  const saved = saveGroupConfig({
    agentGroupId,
    patch: formPatch(value),
    actor: actor.actorId,
    source: 'runtime-board',
    reason: 'runtime board group configuration form',
    operationId: actor.operationId
      ? `runtime-board-config:${actor.operationId}`
      : `runtime-board-config:${agentGroupId}:${Date.now()}`,
    expectedRevisionId:
      expectedRevisionId !== undefined ? expectedRevisionId : getCurrentGroupConfigRevisionId(agentGroupId),
  });

  writeGroupHostFieldsGuarded(agentGroupId, saved.outcome === 'unchanged' ? expectedRevisionId : undefined, () => {
    if (value.scalars.image_tag) setAgentGroupImageTag(agentGroupId, value.scalars.image_tag);
    const { ...otherGroupFields } = value.group;
    if (Object.keys(otherGroupFields).length > 0) updateAgentGroup(agentGroupId, otherGroupFields);
    if (Object.keys(value.flags).length > 0) {
      setAgentGroupConfigFlags(agentGroupId, value.flags, {
        actorKind: 'user',
        actorId: actor.actorId,
        reason: 'runtime board group configuration form',
        operationId: actor.operationId ?? null,
      });
    }
  });
  return { revisionId: saved.revisionId, revisionNumber: saved.revisionNumber };
}
