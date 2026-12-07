import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/index.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig } from '../../shared/groups-host/group-config-save.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { bootstrapGuestAgent, GUEST_AGENT_GROUP_ID } from './guest-agent.js';

const api = {
  agent: { initGroupFolder: () => undefined },
  settings: { get: (key: string) => (key === 'CODEX_MODEL' ? 'gpt-test-model' : undefined) },
} as unknown as HostExtensionAPI<'agent'>;

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => {
  closeDb();
});

describe('guest agent', () => {
  it('is created chat-only and put back to chat-only when someone widens it', () => {
    bootstrapGuestAgent(api);
    expect(getAgentGroup(GUEST_AGENT_GROUP_ID)?.name).toBe('访客');
    const sealed = {
      toolAccess: 'none',
      skills: [],
      mcpTools: [],
      mcpServers: {},
      additionalMounts: [],
      cliScope: 'disabled',
      destinationScope: 'origin',
    };
    expect(getGroupConfig(GUEST_AGENT_GROUP_ID)).toMatchObject(sealed);
    expect(getGroupConfig(GUEST_AGENT_GROUP_ID)?.runtimeRoutes).toEqual({
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'gpt-test-model' } },
    });

    saveGroupConfig({
      agentGroupId: GUEST_AGENT_GROUP_ID,
      patch: { toolAccess: null, mcpTools: null, skills: 'all', cliScope: 'group', destinationScope: 'group' },
      actor: 'test',
      source: 'test',
      reason: 'widen',
      operationId: 'widen-1',
      expectedRevisionId: getCurrentGroupConfigRevisionId(GUEST_AGENT_GROUP_ID),
    });
    bootstrapGuestAgent(api);
    expect(getGroupConfig(GUEST_AGENT_GROUP_ID)).toMatchObject(sealed);
  });
});
