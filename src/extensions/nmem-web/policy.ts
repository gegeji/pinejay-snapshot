import { productFailure } from '../../shared/i18n/product-errors.js';
import { getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { getAllLogicalChannels } from '../../shared/db/logical-channels.js';
import { getAllMessagingGroups } from '../../shared/db/messaging-groups.js';
import { getActiveSessions } from '../../shared/db/sessions.js';
import {
  deleteNmemScopeSetting,
  getNmemScopeSetting,
  listNmemScopeSettings,
  normalizeNmemCapabilityMode,
  normalizeNmemMode,
  normalizeNmemScope,
  resolveNmemPolicyDetails,
  upsertNmemScopeSetting,
  type NmemCapabilityMode,
  type NmemMode,
} from '../nmem/nmem-policy.js';
import { NMEM_CONTRIBUTE_TOOLS, NMEM_READ_TOOLS, providerSupportsNmemMcp } from '../nmem/nmem-mcp.js';
import { resolveNmemSessionRuntime } from '../nmem/runtime-route.js';
import type { Session } from '../../shared/types.js';
import { newId } from '../../shared/contracts/shared/ids.js';

const BUILTIN_READ_TOOLS = ['nmem_feed_query', 'nmem_evolves_query'] as const;

export type { NmemPolicyBindingView } from '../../shared/contracts/shared/nmem-wire.js';
import type { NmemPolicyBindingView, NmemPolicyView } from '../../shared/contracts/shared/nmem-wire.js';

interface BindingNameIndex {
  groups: Map<string, ReturnType<typeof getAllAgentGroups>[number]>;
  logical: Map<string, ReturnType<typeof getAllLogicalChannels>[number]>;
  messaging: Map<string, ReturnType<typeof getAllMessagingGroups>[number]>;
}

function buildBindingNameIndex(): BindingNameIndex {
  return {
    groups: new Map(getAllAgentGroups().map((group) => [group.id, group])),
    logical: new Map(getAllLogicalChannels().map((channel) => [channel.id, channel])),
    messaging: new Map(getAllMessagingGroups().map((group) => [group.id, group])),
  };
}

function bindingView(session: Session, names: BindingNameIndex): NmemPolicyBindingView {
  const { groups, logical, messaging } = names;
  const agent = groups.get(session.agent_group_id);
  const resolution = resolveNmemPolicyDetails(session);
  const provider = resolveNmemSessionRuntime(session);
  const mcpAttached = providerSupportsNmemMcp(provider);
  const mcp = mcpAttached
    ? resolution.policy.writeEnabled
      ? [...NMEM_READ_TOOLS, ...NMEM_CONTRIBUTE_TOOLS]
      : [...NMEM_READ_TOOLS]
    : [];
  const builtIn = mcpAttached ? [...BUILTIN_READ_TOOLS] : [];
  return {
    sessionId: session.id,
    agentGroupId: session.agent_group_id,
    agentName: agent?.name ?? session.agent_group_id,
    logicalChannelId: session.logical_channel_id ?? null,
    logicalChannelName: session.logical_channel_id ? (logical.get(session.logical_channel_id)?.name ?? null) : null,
    messagingGroupId: session.messaging_group_id ?? null,
    messagingGroupName: session.messaging_group_id ? (messaging.get(session.messaging_group_id)?.name ?? null) : null,
    provider,
    containerStatus: session.container_status,
    effective: resolution.policy,
    sources: resolution.sources,
    tools: {
      mcpAttached,
      mcp,
      builtIn,
      enforcement: !mcpAttached
        ? 'unsupported'
        : ['claude', 'codex'].includes(provider.toLowerCase())
          ? 'hard_allowlist'
          : 'provider_advisory',
      runningTurnMayBeStale: session.container_status === 'running' || session.container_status === 'idle',
    },
  };
}

export function queryNmemPolicyView(): NmemPolicyView {
  const names = buildBindingNameIndex();
  return {
    settings: listNmemScopeSettings(),
    logicalChannels: [...names.logical.values()].map((channel) => ({ id: channel.id, name: channel.name })),
    messagingGroups: [...names.messaging.values()].map((group) => ({
      id: group.id,
      name: group.name ?? group.id,
      channelType: group.channel_type,
    })),
    bindings: getActiveSessions().map((session) => bindingView(session, names)),
  };
}

interface PolicyWriteRequest {
  method: string;
  pathname: string;
  body: Record<string, unknown>;
  actorId: string;
}

export interface PolicyWriteResult {
  status: number;
  body: Record<string, unknown>;
}

function snapshot(scopeType: string, scopeId: string): string {
  return JSON.stringify(
    getNmemScopeSetting(scopeType as 'default' | 'logical_channel' | 'messaging_group', scopeId) ?? null,
  );
}

function requiresConfirm(input: {
  existingCapability: NmemCapabilityMode;
  capabilityMode?: NmemCapabilityMode;
  exportMode?: NmemMode;
  hasSpace: boolean;
  unset?: boolean;
}): boolean {
  const rank: Record<NmemCapabilityMode, number> = { inherit: -1, observe: 0, contribute: 1, curate: 2, admin: 3 };
  const dropsExplicitPin =
    input.existingCapability !== 'inherit' && (input.unset === true || input.capabilityMode === 'inherit');
  return (
    dropsExplicitPin ||
    (input.capabilityMode !== undefined && rank[input.capabilityMode] > rank[input.existingCapability]) ||
    input.exportMode === 'enabled' ||
    input.hasSpace
  );
}

function scopeDisplayName(scopeType: string, scopeId: string): string | null {
  if (scopeType === 'logical_channel') return getAllLogicalChannels().find((c) => c.id === scopeId)?.name ?? null;
  if (scopeType === 'messaging_group') return getAllMessagingGroups().find((g) => g.id === scopeId)?.name ?? null;
  return null;
}

export class NmemPolicyWriteRouter {
  private readonly results = new Map<string, PolicyWriteResult>();

  async handle(input: PolicyWriteRequest): Promise<PolicyWriteResult | null> {
    if (input.method !== 'POST') return null;
    const isUpdate = input.pathname === '/api/nmem/policy/scopes/update';
    const isUnset = input.pathname === '/api/nmem/policy/scopes/unset';
    if (!isUpdate && !isUnset) return null;
    const opId = typeof input.body.opId === 'string' && input.body.opId ? input.body.opId : newId('op');
    const cached = this.results.get(opId);
    if (cached) return cached;
    let normalized: ReturnType<typeof normalizeNmemScope>;
    try {
      normalized = normalizeNmemScope(
        typeof input.body.scopeType === 'string' ? input.body.scopeType : '',
        typeof input.body.scopeId === 'string' ? input.body.scopeId : '',
      );
    } catch (error) {
      const failure = productFailure(
        input.body.scopeType === 'default' ||
          input.body.scopeType === 'logical_channel' ||
          input.body.scopeType === 'messaging_group'
          ? 'nmem_policy_scope_required'
          : 'nmem_policy_scope_type',
        {},
      );
      return {
        status: 400,
        body: {
          error: error instanceof Error ? error.message : String(error),
          errorCode: failure.code,
          errorMessage: failure.message,
        },
      };
    }

    const before = snapshot(normalized.scopeType, normalized.scopeId);
    const existing = getNmemScopeSetting(normalized.scopeType, normalized.scopeId);
    let capabilityMode: NmemCapabilityMode | undefined;
    let exportMode: NmemMode | undefined;
    let workingMemoryMode: NmemMode | undefined;
    try {
      capabilityMode = normalizeNmemCapabilityMode(input.body.capabilityMode, 'capabilityMode');
      exportMode = normalizeNmemMode(input.body.exportMode, 'exportMode');
      workingMemoryMode = normalizeNmemMode(input.body.workingMemoryMode, 'workingMemoryMode');
    } catch (error) {
      const code =
        capabilityMode === undefined && input.body.capabilityMode !== undefined
          ? 'nmem_policy_capability'
          : exportMode === undefined && input.body.exportMode !== undefined
            ? 'nmem_policy_export'
            : 'nmem_policy_working_memory';
      const failure = productFailure(code, {});
      return {
        status: 400,
        body: {
          error: error instanceof Error ? error.message : String(error),
          errorCode: failure.code,
          errorMessage: failure.message,
        },
      };
    }
    const hasSpace = Object.prototype.hasOwnProperty.call(input.body, 'space');
    const space = hasSpace ? (input.body.space === null ? null : String(input.body.space)) : undefined;
    const confirm = input.body.confirm === true;
    const confirmInput = isUpdate
      ? { existingCapability: existing?.capability_mode ?? 'inherit', capabilityMode, exportMode, hasSpace }
      : { existingCapability: existing?.capability_mode ?? 'inherit', hasSpace: false, unset: true };
    if (!confirm && requiresConfirm(confirmInput)) {
      return {
        status: 409,
        body: {
          requiresConfirm: true,
          opId,
          confirmation: {
            action: isUpdate ? 'update' : 'unset',
            scope: {
              type: normalized.scopeType,
              id: normalized.scopeId,
              name: scopeDisplayName(normalized.scopeType, normalized.scopeId),
            },
          },
        },
      };
    }

    const action = isUpdate ? 'nmem.policy.update' : 'nmem.policy.unset';
    recordAuditEvent({
      actorKind: 'user',
      actorId: input.actorId,
      action,
      status: 'requested',
      targetKind: 'nmem_scope_setting',
      targetId: `${normalized.scopeType}:${normalized.scopeId}`,
      operationId: opId,
      beforeDiff: before,
      summary: `Requested ${action}`,
    });
    try {
      if (isUpdate) {
        if (!capabilityMode && !exportMode && !workingMemoryMode && !hasSpace) {
          throw new Error('no nMem policy fields supplied');
        }
        upsertNmemScopeSetting({
          scopeType: normalized.scopeType,
          scopeId: normalized.scopeId,
          capabilityMode,
          exportMode,
          workingMemoryMode,
          space,
        });
      } else {
        deleteNmemScopeSetting(normalized.scopeType, normalized.scopeId);
      }
      const after = snapshot(normalized.scopeType, normalized.scopeId);
      recordAuditEvent({
        actorKind: 'user',
        actorId: input.actorId,
        action,
        status: 'succeeded',
        targetKind: 'nmem_scope_setting',
        targetId: `${normalized.scopeType}:${normalized.scopeId}`,
        operationId: opId,
        beforeDiff: before,
        afterDiff: after,
        summary: `${action} succeeded`,
      });
      const result: PolicyWriteResult = { status: 200, body: { ok: true, opId, policy: queryNmemPolicyView() } };
      this.results.set(opId, result);
      if (this.results.size > 500) this.results.delete(this.results.keys().next().value!);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordAuditEvent({
        actorKind: 'user',
        actorId: input.actorId,
        action,
        status: 'failed',
        targetKind: 'nmem_scope_setting',
        targetId: `${normalized.scopeType}:${normalized.scopeId}`,
        operationId: opId,
        beforeDiff: before,
        summary: message,
      });
      const failure = productFailure(
        message === 'no nMem policy fields supplied'
          ? 'nmem_policy_no_fields'
          : message === 'nmem_scope_settings table is missing; run migrations first'
            ? 'nmem_policy_storage'
            : 'nmem_policy_save_failed',
        {},
      );
      return { status: 400, body: { error: message, opId, errorCode: failure.code, errorMessage: failure.message } };
    }
  }
}
