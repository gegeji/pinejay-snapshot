import { createAgentGroup } from '../db/agent-groups.js';
import { getProviderModelDefaults } from '../config.js';
import { getCurrentGroupConfigRevisionId } from './config-revisions.js';
import { saveGroupConfig } from './group-config-save.js';
import { initGroupFilesystem } from './group-init.js';
import { channelRuntime, primaryRuntimeRoutes, type RuntimeChannel } from './runtime-routes.js';
import type { AgentGroup } from '../types.js';

export interface ProvisionAgentGroupOptions {
  instructions?: string;
  channel?: RuntimeChannel;
  model?: string | null;
  outlet?: string;
  effort?: string | null;
}

export function materializeNewGroupRuntime(agentGroupId: string, opts: ProvisionAgentGroupOptions = {}): void {
  const channel = opts.channel ?? 'codex-oauth';
  const defaults = getProviderModelDefaults();
  const model = opts.model?.trim() || defaults[channelRuntime(channel)];
  if (!model) throw new Error(`Cannot provision ${agentGroupId}: channel '${channel}' requires an explicit model`);
  const runtimeRoutes = primaryRuntimeRoutes({ channel, model, ...(opts.outlet ? { outlet: opts.outlet } : {}) });

  saveGroupConfig({
    agentGroupId,
    patch: { runtimeRoutes, ...(opts.effort != null ? { effort: opts.effort } : {}) },
    actor: 'provision',
    source: 'provision',
    reason: 'new group runtime route',
    operationId: `provision:${agentGroupId}:${runtimeRoutes.routes.primary.channel}:${model}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
  });
}

export function provisionAgentGroup(group: AgentGroup, opts: ProvisionAgentGroupOptions = {}): void {
  createAgentGroup(group);
  initGroupFilesystem(group, opts.instructions ? { instructions: opts.instructions } : undefined);

  materializeNewGroupRuntime(group.id, opts);
}
