import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  setting: undefined as string | undefined,
  cliScope: 'global' as string,
  requestApproval: vi.fn(),
  auditQuery: vi.fn((_query: unknown) => [] as unknown[]),
}));

vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../shared/extension-host/host-settings.js', () => ({ readHostSetting: () => state.setting }));
vi.mock('../../shared/groups-host/group-config.js', () => ({ getGroupConfig: () => ({ cliScope: state.cliScope }) }));
vi.mock('../../shared/db/sessions.js', () => ({
  getSession: (id: string) => (id === 'sess-1' ? { id, agent_group_id: 'ag-1' } : undefined),
}));
vi.mock('../../shared/db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => (id === 'ag-1' ? { id, name: 'helper' } : undefined),
}));
vi.mock('../../shared/db/audit-events.js', () => ({ getAuditEvents: state.auditQuery }));
vi.mock('../approvals/primitive.js', () => ({
  requestApproval: state.requestApproval,
  getApprovalHandler: () => ({}),
}));
vi.mock('./group-config-read.js', () => ({
  queryGroupConfig: (id: string) => (id === 'ag-1' ? { agentGroupId: id, container: { mcpServers: {} } } : null),
  redactGroupConfigView: (view: unknown) => ({ ...(view as object), redacted: true }),
}));
vi.mock('./write-backends.js', () => ({ createRuntimeBoardWriteRouter: vi.fn() }));

import { dispatch } from '../cli/dispatch.js';
import { installCliRegistry } from '../cli/registry.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';
import { boardWriteCliResource } from './write-cli.js';
import {
  RuntimeBoardWriteRouter,
  matchWriteRoute,
  type RuntimeBoardWriteBackends,
  type WriteRequest,
} from './write-routes.js';

function backends(): RuntimeBoardWriteBackends {
  return {
    cancelDelivery: vi.fn(async () => ({ sessionFound: true })),
    retryDeliveryNow: vi.fn(async () => ({ sessionFound: true, touched: true })),
    acceptSuggestedJob: vi.fn(async () => ({ sessionFound: true })),
    dismissSuggestedJob: vi.fn(async () => ({ sessionFound: true })),
    runBackup: vi.fn(() => ({ ok: true, severity: 'pass', reason: 'backed up' })),
    getBackupStatus: vi.fn(() => ({ backups: [] })),
    getSpawnPauseState: vi.fn(() => ({
      paused: false,
      reason: null,
      actorKind: 'system',
      actorId: null,
      updatedAt: 't',
    })),
    setSpawnPause: vi.fn((paused: boolean, actorId: string, reason: string | null) => ({
      paused,
      reason,
      actorKind: 'user',
      actorId,
      updatedAt: 't',
    })),
    stopContainer: vi.fn(async (sessionId: string) => ({ sessionFound: sessionId !== 'missing', stopped: true })),
    cancelCurrentTask: vi.fn(async () => ({ sessionFound: true, current: true, cancelled: true })),
    rebuildGroupContainers: vi.fn(async () => ({ groupFound: true, stoppedCount: 1 })),
    loadGroupConfig: vi.fn(() => null),
    saveGroupConfig: vi.fn(() => undefined),
    createAgentViaWizard: vi.fn(() => ({ created: true, agentGroupId: 'ag-new' })),
    loadGroupForDelete: vi.fn(() => null),
    deleteAgentGroupCascade: vi.fn(() => undefined),
    deleteWidget: vi.fn(() => ({ widgetFound: true, alreadyDeleted: false, title: 'chart' })),
    setGroupArchived: vi.fn(() => ({ groupFound: true, archivedAt: null })),
    setIssueAck: vi.fn((_key: string, until: string | null, reason: string | null) => ({ until, reason })),
  };
}

let audit: RecordAuditEventInput[];
let fakes: RuntimeBoardWriteBackends;
let handled: WriteRequest[];

beforeEach(() => {
  state.setting = undefined;
  state.cliScope = 'global';
  state.requestApproval.mockReset();
  audit = [];
  handled = [];
  fakes = backends();
  const router = new RuntimeBoardWriteRouter({ backends: fakes, recordAudit: (input) => audit.push(input) });
  const handle = router.handle.bind(router);
  vi.spyOn(router, 'handle').mockImplementation(async (req) => {
    handled.push(req);
    return handle(req);
  });
  installCliRegistry({ resources: [boardWriteCliResource(() => router)] });
});

const HOST: CallerContext = { caller: 'host' };
const AGENT: CallerContext = { caller: 'agent', sessionId: 'sess-1', agentGroupId: 'ag-1', messagingGroupId: 'mg-1' };

function run(command: string, args: Record<string, unknown> = {}, ctx: CallerContext = HOST) {
  return dispatch({ id: 'r1', command: `board-${command}`, args }, ctx);
}

describe('each command is the panel route', () => {
  const cases: Array<[string, Record<string, unknown>, string, string, Record<string, unknown>?]> = [
    [
      'issue-ack',
      { id: 'iss-1', until: '2026-12-01T00:00:00Z', reason: 'known' },
      '/api/runtime-board/issues/iss-1/ack',
      'issue-ack-set',
      { until: '2026-12-01T00:00:00Z', reason: 'known' },
    ],
    [
      'issue-ack',
      { id: 'iss-1', clear: true },
      '/api/runtime-board/issues/iss-1/ack',
      'issue-ack-set',
      { until: null },
    ],
    [
      'stop-container',
      { session: 's/1', yes: true },
      '/api/runtime-board/sessions/s%2F1/stop-container',
      'stop-container',
    ],
    [
      'cancel-task',
      { session: 's', task: 't', yes: true },
      '/api/runtime-board/sessions/s/tasks/t/cancel-current',
      'cancel-current-task',
    ],
    [
      'delivery-cancel',
      { session: 's', message: 'm', yes: true },
      '/api/runtime-board/sessions/s/delivery/m/cancel',
      'delivery-cancel',
    ],
    [
      'delivery-retry',
      { session: 's', message: 'm' },
      '/api/runtime-board/sessions/s/delivery/m/retry-now',
      'delivery-retry-now',
    ],
    [
      'suggested-job-accept',
      { session: 's', suggestion: 'j' },
      '/api/runtime-board/sessions/s/suggested-jobs/j/accept',
      'suggested-accept',
    ],
    [
      'suggested-job-dismiss',
      { session: 's', suggestion: 'j' },
      '/api/runtime-board/sessions/s/suggested-jobs/j/dismiss',
      'suggested-dismiss',
    ],
    ['backup', { yes: true }, '/api/runtime-board/backup', 'backup'],
    [
      'spawn-pause',
      { on: true, reason: 'maintenance' },
      '/api/runtime-board/spawn-pause',
      'spawn-pause-set',
      { on: true, reason: 'maintenance' },
    ],
    ['spawn-pause', { off: true }, '/api/runtime-board/spawn-pause', 'spawn-pause-set', { on: false }],
    [
      'group-config-save',
      { id: 'ag-1', config: '{"assistantName":"x"}', 'expected-revision': 'rev-1' },
      '/api/runtime-board/group-configs/ag-1',
      'group-config-save',
      { config: { assistantName: 'x' }, expectedRevisionId: 'rev-1' },
    ],
    [
      'group-create',
      { config: '{"name":"n"}' },
      '/api/runtime-board/groups',
      'wizard-create',
      { config: { name: 'n' } },
    ],
    ['group-delete', { id: 'g' }, '/api/runtime-board/groups/g/delete', 'group-delete'],
    ['group-rebuild', { id: 'g', yes: true }, '/api/runtime-board/groups/g/rebuild', 'group-rebuild'],
    ['group-archive', { id: 'g' }, '/api/runtime-board/groups/g/archive', 'group-archive-set', { archived: true }],
    ['group-unarchive', { id: 'g' }, '/api/runtime-board/groups/g/archive', 'group-archive-set', { archived: false }],
    ['widget-delete', { id: 'w', yes: true }, '/api/runtime-board/widgets/w/delete', 'widgets-delete'],
  ];

  it.each(cases)('%s %j', async (command, args, pathname, kind, body) => {
    await run(command, args);
    expect(handled).toHaveLength(1);
    const [req] = handled;
    expect(req.method).toBe('POST');
    expect(req.pathname).toBe(pathname);
    expect(req.entry).toBe('local');
    expect(req.actorId).toBe('ncl:operator');
    expect(req.body.opId).toMatch(/^ncl-/);
    expect(matchWriteRoute('POST', pathname)).toMatchObject({ kind });
    if (body) expect(req.body).toMatchObject(body);
  });

  it('reads the status probes through the same router', async () => {
    for (const [command, pathname] of [
      ['backup-status', '/api/runtime-board/backup/status'],
      ['spawn-pause-status', '/api/runtime-board/spawn-pause'],
      ['public-access-status', '/api/runtime-board/public-access'],
    ]) {
      handled = [];
      await run(command);
      expect(handled[0]).toMatchObject({ method: 'GET', pathname });
    }
  });

  it('offers no command that changes public access', async () => {
    const res = await run('public-access-set', { origin: 'https://x', port: '1', yes: true });
    expect(res).toMatchObject({ ok: false, error: { code: 'unknown-command' } });
  });

  it('refuses bad arguments before reaching the router', async () => {
    for (const [command, args] of [
      ['issue-ack', { id: 'k' }],
      ['issue-ack', { id: 'k', until: 'x', clear: true }],
      ['spawn-pause', {}],
      ['stop-container', {}],
      ['group-config-save', { id: 'g', config: '{not json' }],
    ] as const) {
      const res = await run(command, args);
      expect(res).toMatchObject({ ok: false, error: { code: 'invalid-args' } });
    }
    expect(handled).toHaveLength(0);
  });
});

describe('the page behaviour is kept', () => {
  it('previews without --yes and applies with it, audited as the operator', async () => {
    const preview = await run('stop-container', { session: 's' });
    expect(preview).toMatchObject({ ok: true, data: { applied: false, requiresConfirm: true } });
    expect(fakes.stopContainer).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);

    const done = await run('stop-container', { session: 's', yes: true });
    expect(done).toMatchObject({ ok: true, data: { applied: true, stopped: true } });
    expect(fakes.stopContainer).toHaveBeenCalledTimes(1);
    expect(audit.map((row) => [row.status, row.actorId])).toEqual([
      ['requested', 'ncl:operator'],
      ['succeeded', 'ncl:operator'],
    ]);
    expect(audit[0].operationId).toBe((done as { data: { opId: string } }).data.opId);
  });

  it('returns the first result for a repeated --op-id', async () => {
    await run('backup', { yes: true, 'op-id': 'nightly' });
    const again = await run('backup', { yes: true, 'op-id': 'nightly' });
    expect(fakes.runBackup).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ ok: true, data: { opId: 'ncl-nightly', applied: true } });
  });

  it('fails non-zero with the handler body as details', async () => {
    const res = await run('stop-container', { session: 'missing', yes: true });
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'not-found', details: { status: 404, error: 'session_not_found' } },
    });
  });
});

describe('who may run them', () => {
  it('stops every write when the switch is off, reads stay', async () => {
    state.setting = 'off';
    const res = await run('backup', { yes: true });
    expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(handled).toHaveLength(0);
    expect(await run('backup-status')).toMatchObject({ ok: true });
  });

  it('refuses an agent before asking for approval while the switch is at host', async () => {
    const res = await run('group-delete', { id: 'g', yes: true }, AGENT);
    expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(state.requestApproval).not.toHaveBeenCalled();
    const replay = await run('group-delete', { id: 'g', yes: true, _origin_session_id: 'sess-1' });
    expect(replay).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(handled).toHaveLength(0);
  });

  it('asks for approval when the switch is on and records the approved run as the agent', async () => {
    state.setting = 'on';
    const res = await run('widget-delete', { id: 'w', yes: true }, AGENT);
    expect(res).toMatchObject({ ok: false, error: { code: 'approval-pending' } });
    expect(state.requestApproval).toHaveBeenCalledTimes(1);
    expect(handled).toHaveLength(0);

    await run('widget-delete', { id: 'w', yes: true, _origin_session_id: 'sess-1' });
    expect(handled[0].actorId).toBe('agent:helper');
  });

  it('refuses a group-scoped agent', async () => {
    state.setting = 'on';
    state.cliScope = 'group';
    const res = await run('backup-status', {}, AGENT);
    expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('keeps --file and the audit listing to the Host operator', async () => {
    state.setting = 'on';
    const file = await run('group-config-save', { id: 'g', file: '/etc/hosts', _origin_session_id: 'sess-1' });
    expect(file).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await run('audit', {}, AGENT)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    await run('audit', { 'op-id': 'x', limit: '5' });
    expect(state.auditQuery).toHaveBeenLastCalledWith({ operationId: 'ncl-x', operationIdPrefix: 'ncl-', limit: 5 });
  });
});
