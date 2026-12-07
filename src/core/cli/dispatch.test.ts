import { describe, it, expect, vi, beforeEach } from 'vitest';

const approvalState = vi.hoisted(() => ({
  requestApproval: vi.fn(),
  handlers: {} as Record<string, unknown>,
  observedContexts: [] as CallerContext[],
}));

vi.mock('../../shared/log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockGetContainerConfig = vi.fn();
vi.mock('../../shared/groups-host/group-config.js', () => ({
  getGroupConfig: (...args: unknown[]) => mockGetContainerConfig(...args),
}));

const mockGetAgentGroup = vi.fn();
vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (...args: unknown[]) => mockGetAgentGroup(...args),
}));

const mockGetSession = vi.fn();
vi.mock('../../shared/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

const mockGetMessagingGroupAgentByPair = vi.fn();
vi.mock('../../shared/db/messaging-groups.js', () => ({
  getMessagingGroupAgentByPair: (...args: unknown[]) => mockGetMessagingGroupAgentByPair(...args),
}));

const mockGetResource = vi.fn();
vi.mock('./registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./registry.js')>()),
  getResource: (...args: unknown[]) => mockGetResource(...args),
}));

vi.mock('../approvals/primitive.js', () => ({
  requestApproval: approvalState.requestApproval,
  getApprovalHandler: (action: string) => approvalState.handlers[action],
}));

import { register } from './registry.js';

register({
  name: 'test-cmd',
  description: 'test command (non-group resource)',
  resource: 'test',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'groups-test',
  description: 'test command (groups resource)',
  resource: 'groups',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'general-cmd',
  description: 'test command (no resource, like help)',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'sessions-list',
  description: 'test command (sessions resource)',
  resource: 'sessions',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'destinations-list',
  description: 'test command (destinations resource)',
  resource: 'destinations',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'members-add',
  description: 'test command (members resource)',
  resource: 'members',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'wirings-list',
  description: 'test command (wirings resource — not allowed)',
  resource: 'wirings',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'wirings-help',
  description: 'test command (wirings resource help — not allowed in group scope)',
  resource: 'wirings',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'wirings-get',
  description: 'test command (wirings get — group-scope self-service)',
  resource: 'wirings',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'wirings-update',
  description: 'test command (wirings update — group-scope self-service, approval-gated)',
  resource: 'wirings',
  access: 'approval',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

register({
  name: 'groups-list-data',
  description: 'returns mock group rows',
  resource: 'groups',
  access: 'open',
  generic: 'list',
  parseArgs: (raw) => raw,
  handler: async () => [
    { id: 'g1', name: 'my-group' },
    { id: 'g2', name: 'other-group' },
  ],
});

register({
  name: 'sessions-get-data',
  description: 'returns a mock session row',
  resource: 'sessions',
  access: 'open',
  generic: 'get',
  parseArgs: (raw) => raw,
  handler: async (args) => ({
    id: args.id,
    agent_group_id: (args as Record<string, unknown>).belongs_to ?? 'g1',
  }),
});

register({
  name: 'groups-config-get',
  description: 'custom op returning a config object (no id)',
  resource: 'groups',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async () => ({ agent_group_id: 'g1', model: 'opus' }),
});

register({
  name: 'sessions-get',
  description: 'generic sessions get',
  resource: 'sessions',
  access: 'open',
  generic: 'get',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ id: (args as Record<string, unknown>).id, agent_group_id: 'g1' }),
});

register({
  name: 'approval-context-command',
  description: 'approval command that records caller context',
  resource: 'groups',
  access: 'approval',
  parseArgs: (raw) => raw,
  handler: async (_args, ctx) => {
    approvalState.observedContexts.push(ctx);
    return { caller: ctx.caller };
  },
});

register({
  name: 'groups-get',
  description: 'test command (groups get)',
  resource: 'groups',
  access: 'open',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

for (const verb of ['list', 'get', 'help'] as const) {
  register({
    name: `unscoped-${verb}`,
    description: `test command (resource without an agentScope declaration)`,
    resource: 'unscoped',
    access: 'open',
    ...(verb === 'help' ? {} : { generic: verb }),
    parseArgs: (raw) => raw,
    handler: async (args) => ({ echo: args }),
  });
}

register({
  name: 'wirings-delete',
  description: 'test command (wirings delete — not offered to group scope)',
  resource: 'wirings',
  access: 'approval',
  parseArgs: (raw) => raw,
  handler: async (args) => ({ echo: args }),
});

import { dispatch } from './dispatch.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';

beforeEach(() => {
  vi.clearAllMocks();
  approvalState.observedContexts.length = 0;
  approvalState.handlers = { cli_command: () => undefined };
  const defs: Record<string, Record<string, unknown>> = {
    groups: { name: 'group', plural: 'groups', scopeField: 'id', agentScope: { group: { idIsAgentGroup: true } } },
    sessions: {
      name: 'session',
      plural: 'sessions',
      scopeField: 'agent_group_id',
      agentScope: {
        group: { ownsRow: (id: string, agentGroupId: string) => mockGetSession(id)?.agent_group_id === agentGroupId },
      },
    },
    destinations: {
      name: 'destination',
      plural: 'destinations',
      scopeField: 'agent_group_id',
      agentScope: { group: { idIsAgentGroup: true } },
    },
    members: { name: 'member', plural: 'members', scopeField: 'agent_group_id', agentScope: { group: {} } },
    wirings: {
      name: 'wiring',
      plural: 'wirings',
      scopeField: 'agent_group_id',
      agentScope: {
        conversation: {
          resolveId: (ctx: { messagingGroupId: string; agentGroupId: string }) =>
            mockGetMessagingGroupAgentByPair(ctx.messagingGroupId, ctx.agentGroupId)?.id,
          verbs: { get: {}, update: { allowedArgs: ['engage_mode', 'engage_pattern'] } },
        },
      },
    },
    unscoped: { name: 'unscoped', plural: 'unscoped', scopeField: 'agent_group_id' },
  };
  mockGetResource.mockImplementation((plural: string) => defs[plural]);
  mockGetMessagingGroupAgentByPair.mockReturnValue({ id: 'w-current', agent_group_id: 'g1' });
});

function agentCtx(overrides?: Partial<Extract<CallerContext, { caller: 'agent' }>>): CallerContext {
  return {
    caller: 'agent',
    sessionId: 's1',
    agentGroupId: 'g1',
    messagingGroupId: 'mg1',
    ...overrides,
  };
}

describe('CLI scope enforcement', () => {
  it('disabled: rejects all CLI requests from agent', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'disabled' });

    const resp = await dispatch({ id: '1', command: 'test-cmd', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('disabled');
    }
  });

  it('group: auto-fills --id with caller agent group', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-test', args: { foo: 'bar' } }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { echo: Record<string, unknown> };
      expect(data.echo.id).toBe('g1');
    }
  });

  it('group: rejects cross-group access', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-test', args: { id: 'other-group' } }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('scoped');
    }
  });

  it('group: allows same-group id', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-test', args: { id: 'g1' } }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('group: blocks cli_scope escalation', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-test', args: { cli_scope: 'global' } }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('cli_scope');
    }
  });

  it('group: blocks cli-scope escalation (hyphenated)', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-test', args: { 'cli-scope': 'global' } }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
    }
  });

  it('group: blocks non-group resources', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'test-cmd', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('test');
    }
  });

  it('group: allows general commands with no resource (e.g. help)', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'general-cmd', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('group: allows sessions, auto-fills --agent_group_id', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'sessions-list', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { echo: Record<string, unknown> };
      expect(data.echo.agent_group_id).toBe('g1');
      expect(data.echo.id).toBeUndefined();
    }
  });

  it('group: allows destinations, auto-fills --id', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'destinations-list', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { echo: Record<string, unknown> };
      expect(data.echo.id).toBe('g1');
    }
  });

  it('group: allows members, auto-fills --group', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'members-add', args: { user: 'u1' } }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { echo: Record<string, unknown> };
      expect(data.echo.group).toBe('g1');
    }
  });

  it('group: refuses a registered resource that declares no agentScope', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'unscoped-list', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('unscoped');
    }
  });

  it('group: refuses every verb of an undeclared resource, including generic list and get', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    for (const command of ['unscoped-list', 'unscoped-get', 'unscoped-help']) {
      const resp = await dispatch({ id: '1', command, args: { id: 'g1', agent_group_id: 'g1' } }, agentCtx());
      expect(resp.ok, command).toBe(false);
      if (!resp.ok) expect(resp.error.code).toBe('forbidden');
    }
  });

  it('group: refuses a command whose resource is not registered', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetResource.mockReturnValue(undefined);

    const resp = await dispatch({ id: '1', command: 'groups-test', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.code).toBe('forbidden');
  });

  it('global: reaches an undeclared resource', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'unscoped-list', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('group: a conversation-bound resource stays closed for verbs it does not list', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    for (const command of ['wirings-list', 'wirings-help', 'wirings-delete']) {
      const resp = await dispatch({ id: '1', command, args: {} }, agentCtx());
      expect(resp.ok, command).toBe(false);
      if (!resp.ok) expect(resp.error.code).toBe('forbidden');
    }
  });

  it('group: rejects cross-group --agent_group_id on a conversation-bound verb', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch(
      { id: '1', command: 'wirings-get', args: { agent_group_id: 'other-group' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.code).toBe('forbidden');
  });

  it('group: a conversation-bound verb without an allowedArgs list takes any other arg', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'wirings-get', args: { extra: 'x' } }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('group: wirings-update allows the engage args and rejects the hyphenated spelling of another arg', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' });
    mockGetAgentGroup.mockReturnValue({ id: 'g1', name: 'Group One' });

    const ok = await dispatch(
      { id: '1', command: 'wirings-update', args: { 'engage-mode': 'pattern', 'engage-pattern': '.' } },
      agentCtx(),
    );
    expect(ok.ok).toBe(false);
    if (!ok.ok) expect(ok.error.code).toBe('approval-pending');

    approvalState.requestApproval.mockClear();
    const refused = await dispatch(
      { id: '1', command: 'wirings-update', args: { 'session-mode': 'agent-shared' } },
      agentCtx(),
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('forbidden');
    expect(approvalState.requestApproval).not.toHaveBeenCalled();
  });

  it('group: blocks non-whitelisted resources (wirings)', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'wirings-list', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('wirings');
    }
  });

  it('group: blocks wirings-help even though wirings-get/update are allowed', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'wirings-help', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.code).toBe('forbidden');
  });

  it.each(['wirings-get', 'wirings-update'])(
    'group: %s resolves --id from the current conversation, ignoring a caller-supplied --id',
    async (command) => {
      mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
      mockGetSession.mockReturnValue({ id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' });
      mockGetAgentGroup.mockReturnValue({ id: 'g1', name: 'Group One' });
      mockGetMessagingGroupAgentByPair.mockReturnValue({ id: 'w-current', agent_group_id: 'g1' });

      const resp = await dispatch(
        { id: '1', command, args: { id: 'w-someone-elses-chat', engage_mode: 'pattern', engage_pattern: '.' } },
        agentCtx(),
      );

      expect(mockGetMessagingGroupAgentByPair).toHaveBeenCalledWith('mg1', 'g1');
      if (command === 'wirings-get') {
        expect(resp.ok).toBe(true);
        if (resp.ok) expect((resp.data as { echo: Record<string, unknown> }).echo.id).toBe('w-current');
      } else {
        expect(resp.ok).toBe(false);
        const approval = approvalState.requestApproval.mock.calls[0][0] as { payload: Record<string, unknown> };
        const frame = approval.payload.frame as { args: Record<string, unknown> };
        expect(frame.args.id).toBe('w-current');
      }
    },
  );

  it.each(['wirings-get', 'wirings-update'])(
    'group: %s is forbidden when the agent is not wired to the current conversation',
    async (command) => {
      mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
      mockGetMessagingGroupAgentByPair.mockReturnValue(undefined);

      const resp = await dispatch({ id: '1', command, args: {} }, agentCtx());

      expect(resp.ok).toBe(false);
      if (!resp.ok) expect(resp.error.code).toBe('forbidden');
      expect(approvalState.requestApproval).not.toHaveBeenCalled();
    },
  );

  it('group: wirings-update rejects an arg outside the engage_mode/engage_pattern allowlist', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch(
      { id: '1', command: 'wirings-update', args: { session_mode: 'agent-shared' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.code).toBe('forbidden');
    expect(approvalState.requestApproval).not.toHaveBeenCalled();
  });

  it('group: rejects cross-group --agent_group_id', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch(
      { id: '1', command: 'sessions-list', args: { agent_group_id: 'other-group' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
    }
  });

  it('group: rejects cross-group --group', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch(
      { id: '1', command: 'members-add', args: { user: 'u1', group: 'other-group' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
    }
  });

  it('global: allows cross-group access', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'test-cmd', args: { id: 'other-group' } }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('global: allows non-group resources', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'test-cmd', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('global: does not auto-fill --id', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'test-cmd', args: { foo: 'bar' } }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { echo: Record<string, unknown> };
      expect(data.echo.id).toBeUndefined();
    }
  });

  it('defaults to group when cli_scope is missing', async () => {
    mockGetContainerConfig.mockReturnValue({});

    const resp = await dispatch({ id: '1', command: 'test-cmd', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
    }
  });

  it('host caller bypasses CLI scope enforcement', async () => {
    const resp = await dispatch({ id: '1', command: 'test-cmd', args: { id: 'any-group' } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    expect(mockGetContainerConfig).not.toHaveBeenCalled();
  });

  it('refuses an approval-gated command when no extension answers CLI approvals', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });
    mockGetSession.mockReturnValue({ id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' });
    approvalState.handlers = {};

    const resp = await dispatch({ id: '1', command: 'approval-context-command', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.code).toBe('handler-error');
    expect(approvalState.requestApproval).not.toHaveBeenCalled();
  });

  it('redacts secret-shaped arg values in the approval question, but keeps non-secret args readable', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' });
    mockGetAgentGroup.mockReturnValue({ id: 'g1', name: 'Group One' });

    await dispatch(
      {
        id: '1',
        command: 'approval-context-command',
        args: { url: 'https://example.com/mcp', token: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345' },
      },
      agentCtx(),
    );

    expect(approvalState.requestApproval).toHaveBeenCalledTimes(1);
    const call = approvalState.requestApproval.mock.calls[0][0] as { question: string };
    expect(call.question).toContain('https://example.com/mcp');
    expect(call.question).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345');
    expect(call.question).toContain('[secret-redacted]');
  });

  it('group: groups list filters out other groups', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-list-data', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as Array<{ id: string }>;
      expect(data).toHaveLength(1);
      expect(data[0].id).toBe('g1');
    }
  });

  it('group: sessions get rejects cross-group session', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's-123', agent_group_id: 'g1' });

    const resp = await dispatch(
      { id: '1', command: 'sessions-get-data', args: { id: 's-123', belongs_to: 'other-group' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('different agent group');
    }
  });

  it('group: sessions get allows own-group session', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's-123', agent_group_id: 'g1' });

    const resp = await dispatch(
      { id: '1', command: 'sessions-get-data', args: { id: 's-123', belongs_to: 'g1' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(true);
  });

  it('global: no post-handler filtering', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'global' });

    const resp = await dispatch({ id: '1', command: 'groups-list-data', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as Array<{ id: string }>;
      expect(data).toHaveLength(2);
    }
  });

  it('group: a custom op returning a non-row object is not falsely rejected', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch({ id: '1', command: 'groups-config-get', args: {} }, agentCtx());

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect((resp.data as { model: string }).model).toBe('opus');
    }
  });

  it('group: sessions-get returns "session not found" for a foreign session UUID', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's-x', agent_group_id: 'other-group' });

    const resp = await dispatch({ id: '1', command: 'sessions-get', args: { id: 's-x' } }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('handler-error');
      expect(resp.error.message).toContain('session not found');
    }
  });

  it('group: sessions-get returns "session not found" for a non-existent UUID', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue(undefined);

    const resp = await dispatch({ id: '1', command: 'sessions-get', args: { id: 's-nope' } }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('handler-error');
      expect(resp.error.message).toContain('session not found');
    }
  });

  it("group: sessions-get allows the caller's own session", async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's-mine', agent_group_id: 'g1' });

    const resp = await dispatch({ id: '1', command: 'sessions-get', args: { id: 's-mine' } }, agentCtx());

    expect(resp.ok).toBe(true);
  });

  it('group: generic list/get fails closed when the resource declares no scopeField', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetResource.mockReturnValue({ name: 'group', plural: 'groups', agentScope: { group: {} } });

    const resp = await dispatch({ id: '1', command: 'groups-list-data', args: {} }, agentCtx());

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('not available in group scope');
    }
  });

  it('group: rejects cross-group id smuggled via the hyphenated flag spelling', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });

    const resp = await dispatch(
      { id: '1', command: 'groups-test', args: { agent_group_id: 'g1', 'agent-group-id': 'other-group' } },
      agentCtx(),
    );

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('forbidden');
      expect(resp.error.message).toContain('scoped');
    }
  });
});

describe('positional target ID fallback', () => {
  it('resolves a dash-joined command whose ID itself contains multiple dashes', async () => {
    const resp = await dispatch(
      { id: '1', command: 'sessions-get-sess-1750000000000-ab12cd34', args: {} },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { id: string };
      expect(data.id).toBe('sess-1750000000000-ab12cd34');
    }
  });

  it('still resolves a single-dash ID (no regression on the simple case)', async () => {
    const resp = await dispatch({ id: '1', command: 'sessions-get-s1', args: {} }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      const data = resp.data as { id: string };
      expect(data.id).toBe('s1');
    }
  });

  it('still returns unknown-command when no prefix is registered', async () => {
    const resp = await dispatch({ id: '1', command: 'not-a-real-command-at-all', args: {} }, { caller: 'host' });

    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.code).toBe('unknown-command');
    }
  });
});

describe('dash-joined positional id resolution', () => {
  it('preserves a UUID-shaped positional id', async () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';

    const resp = await dispatch({ id: '1', command: `groups-get-${uuid}`, args: {} }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    if (resp.ok) {
      expect((resp.data as { echo: Record<string, unknown> }).echo.id).toBe(uuid);
    }
  });
});
