import { describe, it, expect, vi, beforeEach } from 'vitest';

const approvalState = vi.hoisted(() => ({
  requestApproval: vi.fn(),
  observedContexts: [] as unknown[],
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

vi.mock('../../core/approvals/primitive.js', () => ({
  requestApproval: approvalState.requestApproval,
  getApprovalHandler: () => () => undefined,
}));

import { dispatch } from '../../core/cli/dispatch.js';
import { installCliRegistry } from '../../core/cli/registry.js';
import type { CliResource } from '../../shared/contracts/cli-resource.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';
import { cliApprovalContribution } from './approval-action.js';

const approvalHandler = cliApprovalContribution.actions.find((action) => action.action === 'cli_command')!
  .handle as (args: {
  session: unknown;
  payload: Record<string, unknown>;
  userId: string;
  notify: (text: string) => void;
}) => Promise<void>;

const scopedResource = (plural: string, agentScope: CliResource['agentScope']): CliResource => ({
  name: plural.replace(/s$/, ''),
  plural,
  table: plural,
  description: 'fixture',
  idColumn: 'id',
  scopeField: 'agent_group_id',
  agentScope,
  columns: [],
  operations: {},
});

installCliRegistry({
  resources: [
    scopedResource('wirings', {
      conversation: {
        resolveId: (ctx) => mockGetMessagingGroupAgentByPair(ctx.messagingGroupId, ctx.agentGroupId)?.id,
        verbs: { update: { allowedArgs: ['engage_mode', 'engage_pattern'] } },
      },
    }),
    scopedResource('groups', { group: { idIsAgentGroup: true } }),
  ],
  commands: [
    {
      name: 'wirings-update',
      description: 'group-scope self-service, approval-gated',
      resource: 'wirings',
      access: 'approval',
      parseArgs: (raw) => raw,
      handler: async (args) => ({ echo: args }),
    },
    {
      name: 'approval-context-command',
      description: 'approval command that records caller context',
      resource: 'groups',
      access: 'approval',
      parseArgs: (raw) => raw,
      handler: async (_args, ctx) => {
        approvalState.observedContexts.push(ctx);
        return { caller: ctx.caller };
      },
    },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  approvalState.observedContexts.length = 0;
  mockGetMessagingGroupAgentByPair.mockReturnValue({ id: 'w-current', agent_group_id: 'g1' });
});

function agentCtx(): CallerContext {
  return { caller: 'agent', sessionId: 's1', agentGroupId: 'g1', messagingGroupId: 'mg1' };
}

describe('cli_command approval action', () => {
  it('group: re-resolves the wiring on approved replay of wirings-update', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' });
    mockGetAgentGroup.mockReturnValue({ id: 'g1', name: 'Group One' });
    mockGetMessagingGroupAgentByPair.mockReturnValue({ id: 'w-current', agent_group_id: 'g1' });

    const resp = await dispatch(
      { id: '1', command: 'wirings-update', args: { engage_mode: 'pattern', engage_pattern: '.' } },
      agentCtx(),
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.code).toBe('approval-pending');

    const request = approvalState.requestApproval.mock.calls[0][0] as { payload: Record<string, unknown> };
    const notify = vi.fn();

    mockGetMessagingGroupAgentByPair.mockReturnValue(undefined);

    await approvalHandler({
      session: { id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' },
      payload: request.payload,
      userId: 'telegram:admin',
      notify,
    });

    expect(notify).toHaveBeenCalledWith(expect.stringContaining('failed'));
  });

  it('approval replay preserves the original agent caller context', async () => {
    mockGetContainerConfig.mockReturnValue({ cliScope: 'group' });
    mockGetSession.mockReturnValue({ id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' });
    mockGetAgentGroup.mockReturnValue({ id: 'g1', name: 'Group One' });

    const ctx = agentCtx();
    const resp = await dispatch({ id: '1', command: 'approval-context-command', args: {} }, ctx);

    expect(resp.ok).toBe(false);
    expect(approvalState.requestApproval).toHaveBeenCalledTimes(1);

    const approval = approvalState.requestApproval.mock.calls[0][0] as { payload: Record<string, unknown> };
    expect(approval.payload).toEqual({
      frame: {
        id: '1',
        command: 'approval-context-command',
        args: { agent_group_id: 'g1', group: 'g1', id: 'g1', _origin_session_id: 's1' },
      },
      callerContext: ctx,
    });

    await approvalHandler({
      session: { id: 's1', agent_group_id: 'g1', messaging_group_id: 'mg1' },
      payload: approval.payload,
      userId: 'telegram:admin',
      notify: vi.fn(),
    });

    expect(approvalState.observedContexts).toEqual([ctx]);
    expect(approvalState.requestApproval).toHaveBeenCalledTimes(1);
  });
});
