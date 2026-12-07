import { sessionGetsPreview } from '../preview/preview-eligibility.js';
import type { ProviderContainerContribution } from '../../shared/providers/provider-container-registry.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import type { ContainerConfig } from './container-config.js';

export function applyRuntimeFields(containerConfig: ContainerConfig, agentGroup: AgentGroup): boolean {
  let dirty = false;
  if (containerConfig.agentGroupId !== agentGroup.id) {
    containerConfig.agentGroupId = agentGroup.id;
    dirty = true;
  }
  if (containerConfig.groupName !== agentGroup.name) {
    containerConfig.groupName = agentGroup.name;
    dirty = true;
  }
  if (containerConfig.assistantName !== agentGroup.name) {
    containerConfig.assistantName = agentGroup.name;
    dirty = true;
  }
  const desiredAgentlyMailEnabled =
    agentGroup.agently_mail_enabled === undefined ? undefined : agentGroup.agently_mail_enabled !== 0;
  if (containerConfig.agentlyMailEnabled !== desiredAgentlyMailEnabled) {
    containerConfig.agentlyMailEnabled = desiredAgentlyMailEnabled;
    dirty = true;
  }
  return dirty;
}

export function withPreviewEnv(
  contribution: ProviderContainerContribution,
  session: Pick<Session, 'messaging_group_id' | 'thread_id'>,
): ProviderContainerContribution {
  if (!sessionGetsPreview(session)) return contribution;
  return { ...contribution, env: { ...contribution.env, NANOCLAW_PREVIEW_STATE: '1' } };
}
