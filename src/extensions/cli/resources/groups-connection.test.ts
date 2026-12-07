import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../shared/db/connection.js', () => ({ getDb: vi.fn(), hasTable: () => false }));
vi.mock('../../../shared/db/agent-groups.js', () => ({ getAgentGroup: () => ({ id: 'g' }) }));
const mocks = vi.hoisted(() => ({ config: vi.fn(), session: vi.fn(), describe: vi.fn() }));
vi.mock('../../../shared/groups-host/group-config.js', () => ({ getGroupConfig: mocks.config }));
vi.mock('../../../shared/groups-host/config-revisions.js', () => ({
  getCurrentGroupConfig: () => {
    const config = mocks.config();
    return config ? { config, revisionId: 'r1', revisionNumber: 1, savedAt: 't', savedBy: 'test' } : null;
  },
  getCurrentGroupConfigRevisionId: () => 'r1',
}));
vi.mock('../../../shared/db/agent-group-images.js', () => ({ getAgentGroupImageTag: () => null }));
vi.mock('../../../shared/db/sessions.js', () => ({ getSession: mocks.session }));
vi.mock('../../../shared/credentials/model-connections.js', () => ({
  getModelConnections: () => ({ describe: mocks.describe }),
}));
import { dispatch } from '../../../core/cli/dispatch.js';
import { groupsResource } from './groups.js';
import { installCliRegistry } from '../../../core/cli/registry.js';

installCliRegistry({ resources: [groupsResource] });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config.mockReturnValue({
    cliScope: 'group',
    runtimeRoutes: {
      defaultRoute: 'main',
      routes: {
        main: { channel: 'claude-api-key', model: 'claude-native', outlet: 'custom' },
        alternate: { channel: 'codex-oauth', model: 'gpt-native' },
      },
    },
    skills: [],
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
  });
  mocks.describe.mockReturnValue({ credential_configured: true, base_url: 'https://example.test' });
});

const query = (sessionId?: string) =>
  dispatch(
    {
      id: '1',
      command: 'groups-config-get',
      args: {
        id: 'g',
        ...(sessionId ? { 'session-id': sessionId } : {}),
      },
    },
    { caller: 'host' },
  );

describe('group connection status', () => {
  it('keeps the saved config readable when a session pin no longer exists', async () => {
    mocks.session.mockReturnValue({ agent_group_id: 'g', runtime_route_id: 'removed' });
    expect(await query('s')).toMatchObject({
      ok: true,
      data: {
        agent_group_id: 'g',
        runtime_routes: { defaultRoute: 'main' },
        connection: { error: 'unknown-route', route_id: 'removed', session_id: 's' },
      },
    });
    expect(mocks.describe).not.toHaveBeenCalled();
  });

  it('reports missing routes inside the connection instead of losing the config', async () => {
    const row = mocks.config();
    mocks.config.mockReturnValue({ ...row, runtimeRoutes: undefined });
    expect(await query()).toMatchObject({
      ok: true,
      data: {
        agent_group_id: 'g',
        runtime_routes: null,
        connection: { error: 'missing-routes' },
      },
    });
    expect(mocks.describe).not.toHaveBeenCalled();
  });

  it('describes the explicit route instead of stale legacy columns', async () => {
    expect(await query()).toMatchObject({
      ok: true,
      data: {
        connection: {
          model: 'claude-native',
          route_id: 'main',
          route_effect: 'selected-for-next-container-start',
          credential_configured: true,
        },
      },
    });
    expect(mocks.describe).toHaveBeenCalledWith('claude', 'api-key', 'custom');
  });

  it('uses a session pin and rejects a session from another group', async () => {
    mocks.session.mockReturnValue({ agent_group_id: 'g', runtime_route_id: 'alternate' });
    expect(await query('s')).toMatchObject({
      ok: true,
      data: { connection: { model: 'gpt-native', route_id: 'alternate', session_id: 's' } },
    });
    expect(mocks.describe).toHaveBeenCalledWith('codex', 'oauth', undefined);
    mocks.session.mockReturnValue({ agent_group_id: 'other', runtime_route_id: 'alternate' });
    expect(await query('s')).toMatchObject({ ok: false });
  });

  it('keeps host credential sources out of agent queries', async () => {
    const response = await dispatch(
      { id: '1', command: 'groups-config-get', args: {} },
      {
        caller: 'agent',
        agentGroupId: 'g',
        sessionId: 's',
        messagingGroupId: 'm',
      },
    );
    expect(response).toMatchObject({ ok: true });
    expect(mocks.describe).not.toHaveBeenCalled();
    expect(JSON.stringify(response)).not.toContain('credential_configured');
  });
});
