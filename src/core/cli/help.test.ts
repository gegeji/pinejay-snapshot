import { describe, expect, it, vi, beforeAll } from 'vitest';

const mockGetContainerConfig = vi.fn();
vi.mock('../../shared/groups-host/group-config.js', () => ({
  getGroupConfig: (...args: unknown[]) => mockGetContainerConfig(...args),
}));

import { dispatch } from './dispatch.js';
import { installCliRegistry } from './registry.js';
import type { CliResource } from '../../shared/contracts/cli-resource.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';

function agentCtx(overrides?: Partial<Extract<CallerContext, { caller: 'agent' }>>): CallerContext {
  return {
    caller: 'agent',
    sessionId: 's1',
    agentGroupId: 'g1',
    messagingGroupId: 'mg1',
    ...overrides,
  };
}

beforeAll(() => {
  const resources: CliResource[] = [];
  const registerResource = (resource: CliResource): void => void resources.push(resource);
  registerResource({
    name: 'group',
    plural: 'groups',
    table: 'agent_groups',
    description: 'Agent group fixture.',
    idColumn: 'id',
    scopeField: 'id',
    agentScope: { group: { idIsAgentGroup: true } },
    columns: [
      { name: 'id', type: 'string', description: 'UUID.', generated: true },
      { name: 'name', type: 'string', description: 'Display name.', required: true, updatable: true },
    ],
    operations: { list: 'open', get: 'open' },
  });

  registerResource({
    name: 'widget',
    plural: 'widgets',
    table: 'widgets',
    description: 'Widget fixture.',
    idColumn: 'id',
    columns: [
      { name: 'id', type: 'string', description: 'UUID.', generated: true },
      { name: 'kind', type: 'string', description: 'Widget kind.', required: true },
      { name: 'status', type: 'string', description: 'Lifecycle status.', enum: ['on', 'off'], default: 'off' },
      { name: 'label', type: 'string', description: 'Display label.', updatable: true },
    ],
    operations: { list: 'open', get: 'open', create: 'approval' },
    customOperations: {
      launch: {
        access: 'open',
        description: 'Launch the widget.',
        handler: async () => ({ launched: true }),
      },
    },
  });

  installCliRegistry({ resources });
});

describe('help command', () => {
  it('host caller (no cliScope) lists every registered resource', async () => {
    const resp = await dispatch({ id: '1', command: 'help', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toContain('groups');
      expect(text).toContain('widgets');
      expect(text).not.toContain('CLI scope: group');
    }
  });

  it('group-scoped agent only sees whitelisted resources, with the scope banner', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'help', args: {} }, agentCtx());
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toContain('CLI scope: group (--id and group args are auto-filled to your agent group)');
      expect(text).toContain('groups');
      expect(text).not.toContain('widgets');
    }
  });

  it('global-scoped agent sees every resource, no scope banner', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'help', args: {} }, agentCtx());
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).not.toContain('CLI scope: group');
      expect(text).toContain('widgets');
    }
  });
});

describe('<resource>-help command', () => {
  it('lists standard verbs with the generic <id> hint for a non-auto-filled resource', async () => {
    const resp = await dispatch({ id: '1', command: 'widgets-help', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toContain('list [open]');
      expect(text).toContain('get <id> [open]');
      expect(text).toContain('create [approval]');
    }
  });

  it('includes custom operations in the verb list with their access and description', async () => {
    const resp = await dispatch({ id: '1', command: 'widgets-help', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect(resp.data as string).toContain('launch [open] — Launch the widget.');
    }
  });

  it('tags every column with its generated/required/updatable/default/enum metadata', async () => {
    const resp = await dispatch({ id: '1', command: 'widgets-help', args: {} }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toMatch(/--id\s+UUID\.\s*\(auto\)/);
      expect(text).toMatch(/--kind\s+Widget kind\.\s*\(required\)/);
      expect(text).toMatch(/--status\s+Lifecycle status\.\s*\(default: off, values: on \| off\)/);
      expect(text).toMatch(/--label\s+Display label\.\s*\(updatable\)/);
    }
  });

  it('for a group-scope-whitelisted, id-auto-filled resource, adds the auto-fill note and drops the <id> hint', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-help', args: {} }, agentCtx());
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).toContain(
        'Note: --id and group args are auto-filled to your agent group. You do not need to pass them.',
      );
      expect(text).toContain('get [open]');
      expect(text).not.toContain('get <id> [open]');
      expect(text).toMatch(/--id\s+UUID\.\s*\(auto-filled, auto\)/);
    }
  });

  it('outside group scope, the same resource keeps the <id> hint and no auto-fill note', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'groups-help', args: {} }, agentCtx());
    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const text = resp.data as string;
      expect(text).not.toContain('auto-filled to your agent group');
      expect(text).toContain('get <id> [open]');
    }
  });
});
