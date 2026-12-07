import { beforeEach, describe, expect, it, vi } from 'vitest';

const service = vi.hoisted(() => ({ list: vi.fn(), configure: vi.fn(), reload: vi.fn() }));
vi.mock('../../../shared/credentials/model-connections.js', () => ({ getModelConnections: () => service }));
vi.mock('../../../shared/groups-host/group-config.js', () => ({ getGroupConfig: () => ({ cliScope: 'global' }) }));
import { dispatch } from '../../../core/cli/dispatch.js';
import { apiResource } from './api.js';
import { installCliRegistry } from '../../../core/cli/registry.js';

installCliRegistry({ resources: [apiResource] });

beforeEach(() => vi.clearAllMocks());
describe('Host model API commands', () => {
  it('normalizes flags and saves through the shared model connection service', async () => {
    service.configure.mockReturnValue({ id: 'custom', applied: true });
    const response = await dispatch(
      {
        id: '1',
        command: 'api-configure',
        args: {
          id: 'custom',
          runtime: 'claude',
          'base-url': 'https://example.test',
          'api-key': 'private-value',
        },
      },
      { caller: 'host' },
    );
    expect(response).toMatchObject({ ok: true, data: { applied: true } });
    expect(service.configure).toHaveBeenCalledWith({
      id: 'custom',
      runtime: 'claude',
      baseUrl: 'https://example.test',
      apiKey: 'private-value',
    });
    expect(JSON.stringify(response)).not.toContain('private-value');
  });

  it.each(['api-list', 'api-reload', 'api-configure'])(
    'rejects a global agent for %s without invoking the service',
    async (command) => {
      const response = await dispatch(
        { id: '1', command, args: { id: 'custom' } },
        {
          caller: 'agent',
          agentGroupId: 'g',
          sessionId: 's',
          messagingGroupId: 'm',
        },
      );
      expect(response).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining('only through the Host CLI') },
      });
      expect(service.list).not.toHaveBeenCalled();
      expect(service.configure).not.toHaveBeenCalled();
      expect(service.reload).not.toHaveBeenCalled();
    },
  );

  it('queries and explicitly reloads the same Host service', async () => {
    service.list.mockReturnValue({ loaded_at: 'first' });
    service.reload.mockReturnValue({ loaded_at: 'second' });
    expect(await dispatch({ id: '1', command: 'api-list', args: {} }, { caller: 'host' })).toMatchObject({
      ok: true,
      data: { loaded_at: 'first' },
    });
    expect(await dispatch({ id: '2', command: 'api-reload', args: {} }, { caller: 'host' })).toMatchObject({
      ok: true,
      data: { loaded_at: 'second' },
    });
  });
});
