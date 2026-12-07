import { randomUUID } from 'node:crypto';

import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig, type GroupConfigPatch } from '../../shared/groups-host/group-config-save.js';
import { log } from '../../shared/log.js';

export const GUEST_AGENT_GROUP_ID = 'guest_chat';
const GUEST_NAME = '访客';

export function bootstrapGuestAgent(api: HostExtensionAPI<'agent'>): void {
  if (!getAgentGroup(GUEST_AGENT_GROUP_ID))
    createAgentGroup({
      id: GUEST_AGENT_GROUP_ID,
      name: GUEST_NAME,
      folder: GUEST_AGENT_GROUP_ID,
      created_at: new Date().toISOString(),
    });
  api.agent.initGroupFolder(getAgentGroup(GUEST_AGENT_GROUP_ID)!);
  const config = getGroupConfig(GUEST_AGENT_GROUP_ID);
  const patch: GroupConfigPatch = {};
  if (!config) patch.assistantName = GUEST_NAME;
  if (!config?.runtimeRoutes) {
    const model = api.settings.get('CODEX_MODEL')?.trim();
    if (model)
      patch.runtimeRoutes = { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth', model } } };
    else log.warn('Guest agent has no runtime route: the installation sets no Codex model');
  }
  if (config?.toolAccess !== 'none') patch.toolAccess = 'none';
  if (config?.destinationScope !== 'origin') patch.destinationScope = 'origin';
  if (!config || config.skills === 'all' || config.skills.length > 0) patch.skills = [];
  if (!config || config.mcpTools === undefined || config.mcpTools.length > 0) patch.mcpTools = [];
  if (!config || config.additionalMounts.length > 0) patch.additionalMounts = [];
  if (!config || Object.keys(config.mcpServers).length > 0) patch.mcpServers = {};
  if (!config || config.cliScope !== 'disabled') patch.cliScope = 'disabled';
  if (Object.keys(patch).length === 0) return;
  saveGroupConfig({
    agentGroupId: GUEST_AGENT_GROUP_ID,
    patch,
    actor: 'logical-channel-switch-bootstrap',
    source: 'logical-channel-switch-bootstrap',
    reason: 'keep the guest agent chat-only',
    operationId: `guest-agent-bootstrap:${randomUUID()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(GUEST_AGENT_GROUP_ID),
  });
}
