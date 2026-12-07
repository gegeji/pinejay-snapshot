import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseContainerConfig } from '../../core/container/container-config.js';
import { closeDb } from '../../shared/db/index.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import {
  NMEM_MCP_SERVER_NAME,
  NMEM_READ_TOOLS,
  NMEM_WRITE_TOOLS,
  applyDefaultNmemMcpServer,
  nmemMcpServerForProvider,
  providerSupportsNmemMcp,
} from './nmem-mcp.js';
import { upsertNmemScopeSetting } from './nmem-policy.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

function now(): string {
  return new Date().toISOString();
}

const agentGroup: AgentGroup = {
  id: 'qa_agent',
  name: 'QA',
  folder: 'qa',
  created_at: now(),
};

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    agent_group_id: 'qa_agent',
    messaging_group_id: 'mg-1',
    thread_id: null,
    logical_channel_id: 'qa',
    status: 'active',
    container_status: 'idle',
    last_active: null,
    created_at: now(),
    ...overrides,
  };
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup(agentGroup);
  createMessagingGroup({
    id: 'mg-1',
    channel_type: 'telegram',
    platform_id: 'tg-1',
    name: 'QA Chat',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
});

afterEach(() => closeDb());

describe('providerSupportsNmemMcp', () => {
  it('supports Codex and Claude only', () => {
    expect(providerSupportsNmemMcp('codex')).toBe(true);
    expect(providerSupportsNmemMcp('claude')).toBe(true);
    expect(providerSupportsNmemMcp('opencode')).toBe(false);
  });
});

describe('nmemMcpServerForProvider', () => {
  it('uses placeholder-backed HTTP MCP config and provider APP headers', () => {
    expect(nmemMcpServerForProvider('codex')).toMatchObject({
      type: 'streamableHttp',
      url: '${NMEM_API_URL}/mcp/',
      headers: {
        APP: 'Codex',
        Authorization: 'Bearer ${NMEM_API_KEY}',
        'X-NMEM-API-Key': '${NMEM_API_KEY}',
      },
    });
    expect(nmemMcpServerForProvider('claude').headers?.APP).toBe('Claude');
  });
});

describe('applyDefaultNmemMcpServer', () => {
  it('injects the default nMem MCP server for enabled Codex channel sessions', () => {
    const config = parseContainerConfig({});

    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session(),
      provider: 'codex',
    });

    expect(changed).toBe(true);
    expect(config.mcpServers['nowledge-mem']).toEqual(nmemMcpServerForProvider('codex'));
    expect(config.nmemCapability).toBe('contribute');
    expect(NMEM_READ_TOOLS).toEqual(['memory_search', 'mem_fs', 'thread_search', 'read_context_bundle']);
  });

  it('resolves curate capability for talk_review', () => {
    const config = parseContainerConfig({});
    applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session({ logical_channel_id: 'talk_review' }),
      provider: 'codex',
    });
    expect(config.nmemCapability).toBe('curate');
  });

  it('keeps nMem tools available when an ordinary channel disables Working Memory injection', () => {
    upsertNmemScopeSetting({
      scopeType: 'logical_channel',
      scopeId: 'qa',
      workingMemoryMode: 'disabled',
      capabilityMode: 'observe',
    });
    const config = parseContainerConfig({});
    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session(),
      provider: 'codex',
    });
    expect(changed).toBe(true);
    expect(config.nmemCapability).toBe('observe');
    expect(config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME]).toEqual([...NMEM_READ_TOOLS]);
  });

  it('does not override an explicit per-agent nMem MCP server, but still writes its tool-allow list', () => {
    const explicit = {
      type: 'streamableHttp' as const,
      url: 'https://example.test/mcp/',
      headers: { APP: 'Custom' },
    };
    const config = parseContainerConfig({ mcpServers: { 'nowledge-mem': explicit } });

    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session(),
      provider: 'codex',
    });

    expect(changed).toBe(true);
    expect(config.mcpServers['nowledge-mem']).toBe(explicit);
    expect(config.nmemCapability).toBe('contribute');
    expect(config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME]).toEqual([...NMEM_READ_TOOLS, ...NMEM_WRITE_TOOLS]);
    expect(config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME]).not.toContain('memory_delete');
  });

  it('keeps nMem available on Chronicle surfaces', () => {
    const config = parseContainerConfig({});

    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session({ agent_group_id: 'chronicle_agent' }),
      provider: 'codex',
    });

    expect(changed).toBe(true);
    expect(config.mcpServers['nowledge-mem']).toEqual(nmemMcpServerForProvider('codex'));
    expect(config.nmemCapability).toBeDefined();
  });

  it('keeps nMem available on Chronicle web surfaces independently of prelude injection', () => {
    upsertNmemScopeSetting({
      scopeType: 'default',
      scopeId: '',
      exportMode: 'enabled',
      workingMemoryMode: 'enabled',
    });
    const config = parseContainerConfig({});

    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session({ agent_group_id: 'chronicle_web_agent' }),
      provider: 'codex',
    });

    expect(changed).toBe(true);
    expect(config.mcpServers['nowledge-mem']).toEqual(nmemMcpServerForProvider('codex'));
  });

  it('skips runtimes other than Codex and Claude', () => {
    const config = parseContainerConfig({});

    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session({}),
      provider: 'opencode',
    });

    expect(changed).toBe(false);
    expect(config.mcpServers['nowledge-mem']).toBeUndefined();
  });

  it.each(
    ['chronicle_compiler', 'chronicle_auditor', 'chronicle_adjudicator'].flatMap((groupId) =>
      ['codex', 'claude'].map((provider) => [groupId, provider]),
    ),
  )('keeps nMem alongside the selected built-in tools of %s under %s, pinned to the tier list', (groupId, provider) => {
    const config = parseContainerConfig({ mcpTools: ['chronicle_query', 'chronicle_write'] });
    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session({ agent_group_id: groupId, messaging_group_id: null, logical_channel_id: null }),
      provider,
    });
    expect(changed).toBe(true);
    expect(config.mcpServers['nowledge-mem']).toEqual(nmemMcpServerForProvider(provider));
    expect(config.mcpTools).toEqual(['chronicle_query', 'chronicle_write']);
    expect(config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME]).toEqual([...NMEM_READ_TOOLS, ...NMEM_WRITE_TOOLS]);
  });

  it('can cover backend sessions when the operator enables the default nMem scope', () => {
    upsertNmemScopeSetting({
      scopeType: 'default',
      scopeId: '',
      exportMode: 'enabled',
      workingMemoryMode: 'enabled',
    });
    const config = parseContainerConfig({});

    const changed = applyDefaultNmemMcpServer({
      settings: hostExtensionSettings,
      containerConfig: config,
      session: session({ messaging_group_id: null, logical_channel_id: null }),
      provider: 'claude',
    });

    expect(changed).toBe(true);
    expect(config.mcpServers['nowledge-mem']).toEqual(nmemMcpServerForProvider('claude'));
  });

  describe('mcpServerToolAllow narrowing', () => {
    it('pins the nowledge-mem tool list to read + add/update by default (write on)', () => {
      const config = parseContainerConfig({});

      applyDefaultNmemMcpServer({
        settings: hostExtensionSettings,
        containerConfig: config,
        session: session(),
        provider: 'claude',
      });

      const tools = config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME];
      expect(tools).toBeDefined();
      for (const t of [...NMEM_READ_TOOLS, ...NMEM_WRITE_TOOLS]) {
        expect(tools).toContain(t);
      }
      expect(tools).toContain('memory_add');
      expect(tools).toContain('memory_update');
      expect(tools).not.toContain('memory_delete');
    });

    it('narrows to read-only tools when the scope disables container write', () => {
      upsertNmemScopeSetting({ scopeType: 'messaging_group', scopeId: 'mg-1', writeMode: 'disabled' });
      const config = parseContainerConfig({});

      applyDefaultNmemMcpServer({
        settings: hostExtensionSettings,
        containerConfig: config,
        session: session(),
        provider: 'claude',
      });

      const tools = config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME];
      expect(tools).toEqual([...NMEM_READ_TOOLS]);
      expect(tools).not.toContain('memory_add');
      expect(tools).not.toContain('memory_update');
      expect(tools).not.toContain('memory_delete');
    });

    it('preserves any pre-existing mcpServerToolAllow entries for other servers', () => {
      const config = parseContainerConfig({ mcpServerToolAllow: { 'other-mcp': ['some_tool'] } });

      applyDefaultNmemMcpServer({
        settings: hostExtensionSettings,
        containerConfig: config,
        session: session(),
        provider: 'claude',
      });

      expect(config.mcpServerToolAllow?.['other-mcp']).toEqual(['some_tool']);
      expect(config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME]).toContain('memory_add');
    });
  });
});

const SERVER_MANIFEST = new Set(
  (
    'analyze_artifact_data analyze_source_data check_claims compute_subgraph_pagerank create_artifact create_skill ' +
    'entity_aliases entity_delete entity_merge entity_search explore_graph find_bridge_nodes find_entity_relations ' +
    'find_skills get_community_details get_memory_by_id get_node_details get_space_profile get_wiki_page graph_stats ' +
    'label_delete label_merge library_add list_communities list_crystals list_memory_labels list_spaces ' +
    'list_timeline_reviews mem_fs memory_add memory_delete memory_evolves_chain memory_evolves_revise ' +
    'memory_identity_extract memory_identity_read memory_neighbors memory_relation_add memory_relation_delete ' +
    'memory_relation_list memory_relation_suggest memory_relation_update memory_search memory_supersede memory_update ' +
    'ontology_read propose_skill_improvement query_by_labels query_library query_shortest_path query_sources ' +
    'read_artifact_content read_context_bundle read_skill read_source_content read_working_memory report_skill_outcome ' +
    'resolve_timeline_review save_thread_attachment schedule_follow_up search_artifact_chunks search_source_chunks ' +
    'suggest_skill_check sync_thread thread_delete thread_search trigger_memory_catchup visibility_reason'
  ).split(' '),
);
const DESTRUCTIVE = [
  'memory_delete',
  'thread_delete',
  'entity_delete',
  'label_delete',
  'memory_relation_delete',
  'entity_merge',
  'label_merge',
  'memory_supersede',
];

describe('pinned memory tools against the server manifest', () => {
  for (const capabilityMode of ['observe', 'contribute', 'curate', 'admin'] as const) {
    it(`pins only real, non-destructive tools for ${capabilityMode}`, () => {
      upsertNmemScopeSetting({ scopeType: 'logical_channel', scopeId: 'qa', capabilityMode });
      for (const provider of ['claude', 'codex']) {
        const config = parseContainerConfig({});
        applyDefaultNmemMcpServer({
          settings: hostExtensionSettings,
          containerConfig: config,
          session: session(),
          provider,
        });
        const tools = config.mcpServerToolAllow?.[NMEM_MCP_SERVER_NAME] ?? [];
        expect(tools).toContain('thread_search');
        expect(tools).toContain('mem_fs');
        for (const tool of tools) expect(SERVER_MANIFEST.has(tool)).toBe(true);
        for (const tool of DESTRUCTIVE) expect(tools).not.toContain(tool);
      }
    });
  }
});
