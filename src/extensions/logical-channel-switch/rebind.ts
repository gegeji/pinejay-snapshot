import { randomUUID } from 'node:crypto';

import { getDb } from '../../shared/db/connection.js';
import {
  createLogicalChannelBinding,
  deleteLogicalChannelBindingForEndpoint,
  getLogicalChannel,
  getLogicalChannelBinding,
  getPrimaryLogicalChannelBinding,
  logicalChannelHasDifferentTelegramTopicBinding,
  upsertLogicalChannelBinding,
} from '../../shared/db/logical-channels.js';
import type { LogicalChannelBinding, LogicalChannelBindingRole } from '../../shared/types.js';
import { deletePendingLogicalChannelBindingsForEndpoint } from './pending-logical-channel-bindings.js';

export interface BindingEndpoint {
  channelType: string;
  platformId: string;
  threadId: string | null;
}

export interface RebindRequest {
  logicalChannelId: string;
  role: LogicalChannelBindingRole;
  endpoints: readonly BindingEndpoint[];
}

export interface BindingBackup {
  version: 1;
  takenAt: string;
  entries: Array<{ endpoint: BindingEndpoint; binding: LogicalChannelBinding | null }>;
}

export interface RebindStep {
  endpoint: BindingEndpoint;
  before: LogicalChannelBinding | null;
  action: 'unchanged' | 'role' | 'move' | 'create';
}

export interface RebindPlan {
  logicalChannelId: string;
  agentGroupId: string;
  role: LogicalChannelBindingRole;
  steps: RebindStep[];
  primaryBefore: LogicalChannelBinding | null;
}

export type RebindPlanResult = { ok: true; plan: RebindPlan } | { ok: false; error: string };

function sameEndpoint(a: BindingEndpoint, b: BindingEndpoint): boolean {
  return a.channelType === b.channelType && a.platformId === b.platformId && a.threadId === b.threadId;
}

export function planRebind(request: RebindRequest): RebindPlanResult {
  const channel = getLogicalChannel(request.logicalChannelId);
  if (!channel) return { ok: false, error: `logical channel '${request.logicalChannelId}' does not exist` };
  if (request.role !== 'primary' && request.role !== 'secondary') {
    return { ok: false, error: `role must be primary or secondary, got '${String(request.role)}'` };
  }
  if (request.endpoints.length === 0) return { ok: false, error: 'name at least one endpoint' };
  const steps: RebindStep[] = [];
  for (const [index, endpoint] of request.endpoints.entries()) {
    if (request.endpoints.slice(0, index).some((other) => sameEndpoint(other, endpoint))) {
      return { ok: false, error: `endpoint listed twice: ${describeEndpoint(endpoint)}` };
    }
    if (
      endpoint.threadId !== null &&
      logicalChannelHasDifferentTelegramTopicBinding(
        request.logicalChannelId,
        endpoint.channelType,
        endpoint.platformId,
        endpoint.threadId,
      )
    ) {
      return {
        ok: false,
        error: `logical channel '${request.logicalChannelId}' is already bound to another topic of ${endpoint.platformId}`,
      };
    }
    const before = getLogicalChannelBinding(endpoint.channelType, endpoint.platformId, endpoint.threadId) ?? null;
    const action: RebindStep['action'] = !before
      ? 'create'
      : before.logical_channel_id !== request.logicalChannelId
        ? 'move'
        : before.role !== request.role
          ? 'role'
          : 'unchanged';
    steps.push({ endpoint, before, action });
  }
  return {
    ok: true,
    plan: {
      logicalChannelId: channel.id,
      agentGroupId: channel.agent_group_id,
      role: request.role,
      steps,
      primaryBefore: getPrimaryLogicalChannelBinding(channel.id) ?? null,
    },
  };
}

export function backupEndpoints(endpoints: readonly BindingEndpoint[], now = new Date()): BindingBackup {
  return {
    version: 1,
    takenAt: now.toISOString(),
    entries: endpoints.map((endpoint) => ({
      endpoint,
      binding: getLogicalChannelBinding(endpoint.channelType, endpoint.platformId, endpoint.threadId) ?? null,
    })),
  };
}

export function applyRebind(plan: RebindPlan, now = new Date()): void {
  const db = getDb();
  db.transaction(() => {
    for (const step of plan.steps) {
      const { endpoint } = step;
      const current = getLogicalChannelBinding(endpoint.channelType, endpoint.platformId, endpoint.threadId) ?? null;
      if (
        current?.id !== step.before?.id ||
        current?.logical_channel_id !== step.before?.logical_channel_id ||
        current?.role !== step.before?.role
      ) {
        throw new Error(`binding of ${describeEndpoint(endpoint)} changed since the preview; run the preview again`);
      }
      if (step.action === 'unchanged') continue;
      if (step.action === 'role') {
        upsertLogicalChannelBinding({ ...step.before!, role: plan.role });
      } else {
        deleteLogicalChannelBindingForEndpoint(endpoint.channelType, endpoint.platformId, endpoint.threadId);
        createLogicalChannelBinding({
          id: `lcb-${randomUUID()}`,
          logical_channel_id: plan.logicalChannelId,
          channel_type: endpoint.channelType,
          platform_id: endpoint.platformId,
          thread_id: endpoint.threadId,
          role: plan.role,
          created_at: now.toISOString(),
        });
      }
      deletePendingLogicalChannelBindingsForEndpoint(endpoint.channelType, endpoint.platformId, endpoint.threadId);
    }
  })();
}

export function replayBackup(backup: BindingBackup): void {
  if (backup.version !== 1 || !Array.isArray(backup.entries)) throw new Error('not a binding backup');
  getDb().transaction(() => {
    for (const { endpoint, binding } of backup.entries) {
      deleteLogicalChannelBindingForEndpoint(endpoint.channelType, endpoint.platformId, endpoint.threadId);
      if (binding) createLogicalChannelBinding(binding);
    }
  })();
}

export function describeEndpoint(endpoint: BindingEndpoint): string {
  return `${endpoint.channelType} ${endpoint.platformId} thread ${endpoint.threadId ?? '(none)'}`;
}
