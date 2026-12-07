import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockBuildAgentGroupImage = vi.fn().mockResolvedValue(undefined);
const mockRestartAgentGroupContainers = vi.fn().mockReturnValue(0);
const mockRestartSessionContainer = vi.fn();

const mockGetSession = vi.fn();
vi.mock('../../../shared/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

vi.mock('../../../shared/db/connection.js', () => ({
  getDb: vi.fn(),
  hasTable: vi.fn().mockReturnValue(false),
}));

vi.mock('../../../shared/db/container-configs.js', () => ({
  getContainerConfig: vi.fn(),
  updateContainerConfigScalars: vi.fn(),
  updateContainerConfigJson: vi.fn(),
}));

import { dispatch } from '../../../core/cli/dispatch.js';
import { groupsResource } from './groups.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import { cliHost } from '../host-context.js';

installCliRegistry({ resources: [groupsResource] });
cliHost.set({
  containers: {
    buildGroupImage: (...args) => mockBuildAgentGroupImage(...args),
    restartGroup: (...args) => mockRestartAgentGroupContainers(...args),
    restartSession: (...args) => mockRestartSessionContainer(...args),
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockRestartAgentGroupContainers.mockReturnValue(0);
});

describe('groups restart — post-approval session scoping', () => {
  it('scopes to the originating session when re-dispatched after approval', async () => {
    const resp = await dispatch(
      { id: '1', command: 'groups-restart', args: { id: 'g1', _origin_session_id: 's-caller' } },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toMatchObject({ restarted: 1 });
    }
    expect(mockRestartSessionContainer).toHaveBeenCalledTimes(1);
    expect(mockRestartSessionContainer).toHaveBeenCalledWith('g1', 's-caller', 'restarted via ncl', undefined);
    expect(mockRestartAgentGroupContainers).not.toHaveBeenCalled();
  });

  it('restarts every container in the group for a genuine host-initiated restart', async () => {
    mockRestartAgentGroupContainers.mockReturnValue(3);

    const resp = await dispatch({ id: '1', command: 'groups-restart', args: { id: 'g1' } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data).toMatchObject({ restarted: 3 });
    }
    expect(mockRestartAgentGroupContainers).toHaveBeenCalledWith('g1', 'restarted via ncl', undefined);
    expect(mockRestartSessionContainer).not.toHaveBeenCalled();
  });
});
