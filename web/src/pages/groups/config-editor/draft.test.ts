import { describe, expect, it } from 'vitest';

import type { GroupConfigView } from '../../../hooks/useGroupConfigs';
import {
  REDACTED,
  changedFields,
  draftFromView,
  newKey,
  savePayload,
  validateDraft,
  type ConfigDraft,
  type McpDraft,
} from './draft';

function view(): GroupConfigView {
  return {
    agentGroupId: 'g1',
    name: 'Group One',
    folder: 'group_one',
    hasConfigRow: true,
    updatedAt: null,
    container: {
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: {
          primary: { channel: 'codex-oauth', model: 'gpt-5.6-terra' },
          claude: { channel: 'claude-api-key', model: 'claude-sonnet-4-6', outlet: 'anthropic' },
        },
      },
      effort: 'high',
      imageTag: null,
      assistantName: null,
      maxMessagesPerPrompt: 20,
      cliScope: 'group',
      skills: ['web-fetch'],
      mcpServers: {
        tavily: { url: 'https://mcp.tavily.com/mcp/', headers: { Authorization: REDACTED }, timeout: 30 },
      },
      packagesApt: ['ffmpeg'],
      packagesNpm: [],
      additionalMounts: [{ hostPath: '/srv/archive', containerPath: 'archive', readonly: true }],
    },
    flags: {
      skillUsageRetentionDays: 30,
      agentlyMailEnabled: false,
    },
  };
}

function edit(draft: ConfigDraft, patch: Partial<ConfigDraft>): ConfigDraft {
  return { ...draft, ...patch };
}

describe('group config draft', () => {
  it.each(['fast', 'default'] as const)('preserves Codex service tier %s when editing a model', (serviceTier) => {
    const current = view();
    Object.assign(current.container.runtimeRoutes!.routes.primary, { serviceTier });
    const base = draftFromView(current);
    expect(savePayload(base, { ...base })).toEqual({});
    const routes = base.routes.map((route) => (route.id === 'primary' ? { ...route, model: 'gpt-updated' } : route));
    expect(savePayload(base, edit(base, { routes })).runtimeRoutes).toMatchObject({
      routes: { primary: { model: 'gpt-updated', serviceTier } },
    });
    const switched = routes.map((route) =>
      route.id === 'primary' ? { ...route, channel: 'claude-oauth' as const } : route,
    );
    const payload = savePayload(base, edit(base, { routes: switched })).runtimeRoutes as {
      routes: Record<string, unknown>;
    };
    expect(payload.routes.primary).not.toHaveProperty('serviceTier');
  });
  it('reports no changes for an untouched draft', () => {
    const base = draftFromView(view());
    expect(changedFields(base, base)).toEqual([]);
    expect(savePayload(base, { ...base })).toEqual({});
  });

  it('sends only the changed fields', () => {
    const base = draftFromView(view());
    const next = edit(base, { effort: 'xhigh', maxMessages: '30', name: '  Renamed ' });
    expect(savePayload(base, next)).toEqual({ name: 'Renamed', effort: 'xhigh', maxMessagesPerPrompt: 30 });
  });

  it('writes the whole route table when one route model changes', () => {
    const base = draftFromView(view());
    const routes = base.routes.map((route) => (route.id === 'primary' ? { ...route, model: 'gpt-5.6-sol' } : route));
    const payload = savePayload(base, edit(base, { routes }));
    expect(Object.keys(payload)).toEqual(['runtimeRoutes']);
    expect(payload.runtimeRoutes).toEqual({
      defaultRoute: 'primary',
      routes: {
        primary: { channel: 'codex-oauth', model: 'gpt-5.6-sol' },
        claude: { channel: 'claude-api-key', model: 'claude-sonnet-4-6', outlet: 'anthropic' },
      },
    });
  });

  it('keeps redacted MCP values and untouched protocol fields when another field of the server changes', () => {
    const base = draftFromView(view());
    const mcp = base.mcp.map((server) => ({ ...server, url: 'https://mcp.tavily.com/v2/' }));
    expect(savePayload(base, edit(base, { mcp }))).toEqual({
      mcpServers: {
        tavily: {
          type: 'http',
          url: 'https://mcp.tavily.com/v2/',
          headers: { Authorization: REDACTED },
          timeout: 30,
        },
      },
    });
  });

  it('treats an empty optional text as a cleared value', () => {
    const base = edit(draftFromView(view()), { assistantName: '修史官' });
    expect(savePayload(base, edit(base, { assistantName: '   ' }))).toEqual({ assistantName: null });
  });

  it('flags the checks the endpoint would also make, keyed by field path', () => {
    const base = draftFromView(view());
    const routes = [...base.routes, { ...base.routes[0], key: 'dup', model: '' }];
    const mcp = base.mcp.map((server) => ({
      ...server,
      headers: [...server.headers, { key: 'h2', name: 'X-Token', value: 'plain-secret' }],
    }));
    const mounts = [...base.mounts, { key: 'm2', hostPath: ' ', containerPath: '', readonly: true }];
    const errors = validateDraft(edit(base, { name: '', maxMessages: '0', routes, mcp, mounts }));
    expect(errors.name?.problem).toBe('required');
    expect(errors.maxMessagesPerPrompt?.problem).toBe('positiveInteger');
    expect(errors['runtimeRoutes.routes.primary']?.problem).toBe('routeIdRepeated');
    expect(errors['runtimeRoutes.routes.primary.model']?.problem).toBe('required');
    expect(errors['mcpServers.tavily.headers.X-Token']?.problem).toBe('varReference');
    expect(errors['mcpServers.tavily.headers.Authorization']).toBeUndefined();
    expect(errors['additionalMounts.1.hostPath']?.problem).toBe('required');
  });

  it('accepts a value that is exactly one reference and nothing around it', () => {
    const base = draftFromView(view());
    const withHeader = (value: string) =>
      base.mcp.map((server) => ({ ...server, headers: [{ key: 'h', name: 'Authorization', value }] }));
    expect(validateDraft(edit(base, { mcp: withHeader('${TAVILY_AUTH}') }))).toEqual({});
    for (const value of ['Bearer ${TAVILY_API_KEY}', 'abc-secret${X}', '${A}${B}'])
      expect(
        validateDraft(edit(base, { mcp: withHeader(value) }))['mcpServers.tavily.headers.Authorization']?.problem,
      ).toBe('varReference');
  });

  it('marks a new URL server with an HTTP transport type', () => {
    const base = draftFromView(view());
    const added: McpDraft = {
      key: newKey('mcp'),
      name: 'docs',
      transport: 'url',
      command: '',
      args: [],
      url: 'https://mcp.example.test/mcp',
      env: [],
      headers: [{ key: 'h', name: 'Authorization', value: '${DOCS_AUTH}' }],
      extra: {},
    };
    const payload = savePayload(base, edit(base, { mcp: [...base.mcp, added] })) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(payload.mcpServers.docs).toEqual({
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: '${DOCS_AUTH}' },
    });
    expect(payload.mcpServers.tavily.type).toBe('http');
  });

  it('keeps a stored HTTP spelling and drops the old transport when switching', () => {
    const v = view();
    v.container.mcpServers = {
      remote: { type: 'streamableHttp', url: 'https://mcp.example.test/', headers: { A: '${A}' }, timeout: 5 },
      local: { type: 'stdio', command: 'nmem', args: ['mcp'], env: { T: '${T}' } },
    };
    const base = draftFromView(v);
    const kept = savePayload(
      base,
      edit(base, {
        mcp: base.mcp.map((s) => (s.name === 'remote' ? { ...s, url: 'https://mcp.example.test/v2' } : s)),
      }),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(kept.mcpServers.remote).toEqual({
      type: 'streamableHttp',
      url: 'https://mcp.example.test/v2',
      headers: { A: '${A}' },
      timeout: 5,
    });
    expect(kept.mcpServers.local).toEqual({ type: 'stdio', command: 'nmem', args: ['mcp'], env: { T: '${T}' } });

    const switched = savePayload(
      base,
      edit(base, {
        mcp: base.mcp.map((s) =>
          s.name === 'remote'
            ? { ...s, transport: 'command' as const, command: 'remote-mcp' }
            : { ...s, transport: 'url' as const, url: 'https://local.example.test/' },
        ),
      }),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(switched.mcpServers.remote).toEqual({ command: 'remote-mcp', timeout: 5 });
    expect(switched.mcpServers.local).toEqual({ type: 'http', url: 'https://local.example.test/' });
  });

  it('accepts only the upper-case references the container expands', () => {
    const base = draftFromView(view());
    const mcp = base.mcp.map((server) => ({
      ...server,
      headers: [{ key: 'h', name: 'Authorization', value: '${tavily_key}' }],
    }));
    expect(validateDraft(edit(base, { mcp }))['mcpServers.tavily.headers.Authorization']?.problem).toBe('varReference');
  });
});
