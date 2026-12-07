import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { containerSharedDataAllowed, type ContainerConfigContribution } from '../../shared/contracts/host-service.js';
import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { closeDb } from '../../shared/db/connection.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getMessagingGroupAgentByPair, getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
import { getCurrentGroupConfigRevisionId } from '../../shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import { saveGroupConfig } from '../../shared/groups-host/group-config-save.js';
import { composeHostExtensions } from '../../core/extension-runtime/compose.js';
import { createNmemContainerConfig } from '../nmem/container-config.js';
import { bootstrapCheckAssistant } from './check-assistant.js';
import { chronicleHostExtension } from './extension.js';

const GROUP = 'chronicle_check_assistant';

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('the check assistant group', () => {
  it('is seeded with Opus 5.5 and only the two Chronicle tools, and put back when someone widens it', () => {
    bootstrapCheckAssistant({ initGroupFolder: vi.fn() });
    expect(getAgentGroup(GROUP)?.name).toBe('核对助手');
    const mg = getMessagingGroupByPlatform('web', 'chronicle-check')!;
    expect(getMessagingGroupAgentByPair(mg.id, GROUP)).toMatchObject({ session_mode: 'per-thread' });
    const sealed = {
      toolAccess: 'mcp-only',
      mcpTools: ['chronicle_query', 'chronicle_write'],
      skills: [],
      mcpServers: {},
      additionalMounts: [],
      cliScope: 'disabled',
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: { primary: { channel: 'claude-oauth', model: 'claude-opus-5-5' } },
      },
    };
    expect(getGroupConfig(GROUP)).toMatchObject(sealed);
    saveGroupConfig({
      agentGroupId: GROUP,
      patch: {
        toolAccess: null,
        mcpTools: null,
        skills: 'all',
        cliScope: 'group',
        mcpServers: { extra: { type: 'http', url: 'http://example.test/mcp' } },
        runtimeRoutes: {
          defaultRoute: 'primary',
          routes: { primary: { channel: 'codex-oauth', model: 'gpt-6-luna' } },
        },
      },
      actor: 'test',
      source: 'test',
      reason: 'widen it',
      operationId: 'widen-check-assistant',
      expectedRevisionId: getCurrentGroupConfigRevisionId(GROUP),
    });
    bootstrapCheckAssistant({ initGroupFolder: vi.fn() });
    expect(getGroupConfig(GROUP)).toMatchObject(sealed);
  });

  it('gets no shared data, so the memory server is never added to its MCP servers', () => {
    const runtime = composeHostExtensions([chronicleHostExtension], { recordEvent: () => 'event' });
    const settings = { get: (key: string) => (key === 'NMEM_API_URL' ? 'http://nmem.test' : undefined) };
    const contributions: ContainerConfigContribution[] = [
      ...runtime.containerConfigs.map((entry) => entry.contribution),
      createNmemContainerConfig(settings as unknown as HostExtensionSettings),
    ];
    expect(containerSharedDataAllowed(contributions, GROUP)).toBe(false);
    expect(containerSharedDataAllowed(contributions, 'chronicle_adjudicator')).toBe(true);
    const config = { mcpServers: {} } as Parameters<
      NonNullable<ContainerConfigContribution['mcpServers']>
    >[0]['config'];
    for (const contribution of contributions)
      contribution.mcpServers?.({
        session: { id: 's', agent_group_id: GROUP } as never,
        provider: 'claude',
        sharedDataAllowed: containerSharedDataAllowed(contributions, GROUP),
        config,
      });
    expect(config.mcpServers).toEqual({});
  });
});
