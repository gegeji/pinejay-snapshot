import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetContainerConfig = vi.hoisted(() => vi.fn());
vi.mock('../../../shared/groups-host/group-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../shared/groups-host/group-config.js')>()),
  getGroupConfig: (...args: unknown[]) => mockGetContainerConfig(...args),
}));

import { dispatch } from '../../../core/cli/dispatch.js';
import { installCliRegistry } from '../../../core/cli/registry.js';
import type { CallerContext } from '../../../shared/contracts/shared/ncl-frame.js';
import { cliResources } from './index.js';

const agent: CallerContext = { caller: 'agent', sessionId: 's1', agentGroupId: 'g1', messagingGroupId: 'mg1' };

beforeEach(() => {
  installCliRegistry({ resources: cliResources });
  mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
});

describe('cli resources and group scope', () => {
  it('opens only groups, sessions, destinations and members to the whole group', () => {
    expect(
      cliResources
        .filter((resource) => resource.agentScope?.group)
        .map((resource) => resource.plural)
        .sort(),
    ).toEqual(['destinations', 'groups', 'members', 'sessions']);
  });

  it('binds only the wiring get and update verbs to the current conversation', () => {
    const bound = cliResources.filter((resource) => resource.agentScope?.conversation);
    expect(bound.map((resource) => resource.plural)).toEqual(['wirings']);
    expect(Object.keys(bound[0].agentScope!.conversation!.verbs).sort()).toEqual(['get', 'update']);
    expect(bound[0].agentScope!.conversation!.verbs.update.allowedArgs).toEqual(['engage_mode', 'engage_pattern']);
  });

  it('names the group column of every group-visible resource', () => {
    for (const resource of cliResources.filter((entry) => entry.agentScope?.group)) {
      expect(resource.scopeField, resource.plural).toBeTruthy();
    }
  });

  it('refuses every other resource to a group-scoped agent', async () => {
    const open = new Set(['groups', 'sessions', 'destinations', 'members', 'wirings']);
    for (const resource of cliResources.filter((entry) => !open.has(entry.plural))) {
      for (const verb of ['list', 'help']) {
        const response = await dispatch({ id: '1', command: `${resource.plural}-${verb}`, args: {} }, agent);
        expect(response.ok, `${resource.plural}-${verb}`).toBe(false);
        if (!response.ok) expect(response.error.code).toBe('forbidden');
      }
    }
  });

  it('refuses a group-scoped agent that names another group on a group resource', async () => {
    const response = await dispatch({ id: '1', command: 'groups-get', args: { id: 'g2' } }, agent);
    expect(response.ok).toBe(false);
    if (!response.ok) expect(response.error.code).toBe('forbidden');
  });
});
