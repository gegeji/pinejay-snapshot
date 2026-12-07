import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  setting: undefined as string | undefined,
  routers: [] as Array<{ handle: ReturnType<typeof vi.fn> }>,
  answer: { status: 200, body: { ok: true } } as { status: number; body: Record<string, unknown> },
}));

vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../shared/groups-host/group-config.js', () => ({ getGroupConfig: () => ({ cliScope: 'global' }) }));
vi.mock('../../shared/db/sessions.js', () => ({ getSession: () => undefined }));
vi.mock('../../shared/db/agent-groups.js', () => ({ getAgentGroup: () => undefined }));
vi.mock('../../core/approvals/primitive.js', () => ({ requestApproval: vi.fn(), getApprovalHandler: () => ({}) }));
vi.mock('./policy.js', () => ({
  queryNmemPolicyView: () => ({ settings: [] }),
  NmemPolicyWriteRouter: class {
    handle = vi.fn(async () => state.answer);
    constructor() {
      state.routers.push(this);
    }
  },
}));
vi.mock('./board-route.js', () => ({ createNmemWebBoardRoute: vi.fn(() => ({ name: 'nmem web' })) }));

import { dispatch } from '../../core/cli/dispatch.js';
import { installCliRegistry } from '../../core/cli/registry.js';
import type { CliResource } from '../../shared/contracts/cli-resource.js';
import { createNmemWebBoardRoute } from './board-route.js';
import { nmemWebHostExtension } from './extension.js';

let resource: CliResource;

beforeEach(() => {
  state.setting = undefined;
  state.routers = [];
  state.answer = { status: 200, body: { ok: true } };
  const resources: CliResource[] = [];
  nmemWebHostExtension.setup({
    settings: { get: () => state.setting },
    registerBoardRoute: vi.fn(),
    registerCliResource: (r: CliResource) => resources.push(r),
  } as never);
  resource = resources[0];
  installCliRegistry({ resources });
});

const run = (command: string, args: Record<string, unknown>) =>
  dispatch({ id: 'r1', command: `memory-policy-${command}`, args }, { caller: 'host' });

describe('memory-policy', () => {
  it('shares one policy router between the page route and the command line', () => {
    expect(resource.plural).toBe('memory-policy');
    expect(state.routers).toHaveLength(1);
    expect(vi.mocked(createNmemWebBoardRoute).mock.lastCall?.[1]).toBe(state.routers[0]);
  });

  it('sends the page request for update and unset', async () => {
    await run('update', { 'scope-type': 'messaging_group', 'scope-id': 'mg-1', capability: 'curate', yes: true });
    await run('unset', { 'scope-type': 'default' });
    const [update, unset] = state.routers[0].handle.mock.calls.map((call) => call[0]);
    expect(update).toMatchObject({
      method: 'POST',
      pathname: '/api/nmem/policy/scopes/update',
      actorId: 'ncl:operator',
      body: { scopeType: 'messaging_group', scopeId: 'mg-1', capabilityMode: 'curate', confirm: true },
    });
    expect(update.body.opId).toMatch(/^ncl-/);
    expect(unset).toMatchObject({ pathname: '/api/nmem/policy/scopes/unset', body: { scopeType: 'default' } });
    expect(unset.body.confirm).toBeUndefined();
  });

  it('turns the page confirmation into a dry run and a refusal into a failure', async () => {
    state.answer = { status: 409, body: { requiresConfirm: true, confirmation: { action: 'unset' } } };
    expect(await run('unset', { 'scope-type': 'default' })).toMatchObject({ ok: true, data: { applied: false } });
    state.answer = { status: 400, body: { error: 'bad scope', errorCode: 'nmem_policy_scope_type' } };
    expect(await run('update', { 'scope-type': 'x' })).toMatchObject({
      ok: false,
      error: { code: 'invalid-args', details: { errorCode: 'nmem_policy_scope_type' } },
    });
  });

  it('obeys the stop switch and keeps agents out until it is on', async () => {
    state.setting = 'off';
    expect(await run('unset', { 'scope-type': 'default' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    state.setting = undefined;
    const agent = await dispatch(
      { id: 'r2', command: 'memory-policy-unset', args: { 'scope-type': 'default' } },
      { caller: 'agent', sessionId: 's', agentGroupId: 'g', messagingGroupId: 'm' },
    );
    expect(agent).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(state.routers[0].handle).not.toHaveBeenCalled();
  });
});
