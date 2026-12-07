import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../container/container-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../container/container-runner.js')>();
  return {
    ...actual,
    killContainer: vi.fn(),
    isContainerRunning: vi.fn(() => true),
    getActiveContainerIncarnation: vi.fn(() => 'inc-test'),
  };
});
vi.mock('../../shared/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/sessions.js')>();
  return { ...actual, getSession: vi.fn(), getSessionsByAgentGroup: vi.fn() };
});
vi.mock('../../shared/db/agent-groups.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/db/agent-groups.js')>();
  return { ...actual, getAgentGroup: vi.fn() };
});

vi.mock('../../shared/workflow/backup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/workflow/backup.js')>();
  return {
    ...actual,
    runBackup: vi.fn(() => ({ ok: true, severity: 'pass', reason: 'workflow backup wrote 1 file(s)', details: {} })),
  };
});

const { wizardGroupsDir } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return { wizardGroupsDir: mkdtempSync(joinPath(tmpdir(), 'wizard-groups-')) };
});
vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return { ...actual, GROUPS_DIR: wizardGroupsDir };
});
vi.mock('../../shared/groups-host/group-provision.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/groups-host/group-provision.js')>();
  return { ...actual, provisionAgentGroup: vi.fn() };
});

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getActiveContainerIncarnation, isContainerRunning, killContainer } from '../container/container-runner.js';
import { closeDb, getDb, initDb } from '../../shared/db/connection.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { getSession, getSessionsByAgentGroup } from '../../shared/db/sessions.js';
import { getSpawnPauseState } from '../../shared/db/spawn-pause.js';
import { provisionAgentGroup } from '../../shared/groups-host/group-provision.js';
import { runBackup } from '../../shared/workflow/backup.js';
import type { AgentGroup, Session } from '../../shared/types.js';
import { createDefaultWriteBackends } from './write-backends.js';
import { ProductError } from '../../shared/i18n/product-errors.js';
import { inboundDbPath, openOutboundDb } from '../session/session-manager.js';

function fakeSession(id: string): Session {
  return {
    id,
    agent_group_id: 'g1',
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'running',
    last_active: null,
    created_at: '2026-07-03T00:00:00.000Z',
  };
}

function fakeGroup(id: string): AgentGroup {
  return { id, name: 'Group', folder: 'group', created_at: '2026-07-03T00:00:00.000Z' };
}

describe('createDefaultWriteBackends — spawn-pause flips the real DB', () => {
  beforeEach(() => {
    initDb(':memory:');
    runMigrations(getDb());
  });
  afterEach(() => closeDb());

  it('setSpawnPause writes the singleton; the db-layer accessor reflects the flip', async () => {
    const backends = createDefaultWriteBackends();
    expect((await backends.getSpawnPauseState()).paused).toBe(false);

    const after = await backends.setSpawnPause(true, 'operator', 'incident-x');
    expect(after).toMatchObject({ paused: true, reason: 'incident-x', actorKind: 'user', actorId: 'operator' });

    const dbState = getSpawnPauseState();
    expect(dbState.paused).toBe(true);
    expect(dbState.reason).toBe('incident-x');
    expect(dbState.actorKind).toBe('user');
    expect(dbState.actorId).toBe('operator');
  });

  it('resuming (paused=false, null reason) clears the previous reason', async () => {
    const backends = createDefaultWriteBackends();
    await backends.setSpawnPause(true, 'operator', 'incident-x');
    const resumed = await backends.setSpawnPause(false, 'operator', null);
    expect(resumed.paused).toBe(false);
    expect(getSpawnPauseState().paused).toBe(false);
    expect(getSpawnPauseState().reason).toBeNull();
  });
});

describe('createDefaultWriteBackends — stop-container invokes killContainer', () => {
  beforeEach(() => vi.clearAllMocks());

  it('resolves the session and calls killContainer with the resolved session id + reason', async () => {
    vi.mocked(getSession).mockReturnValue(fakeSession('sess-42'));
    vi.mocked(isContainerRunning).mockReturnValue(true);
    const backends = createDefaultWriteBackends();

    const res = await backends.stopContainer('sess-42', 'operator stop');
    expect(res).toEqual({ sessionFound: true, stopped: true });
    expect(killContainer).toHaveBeenCalledWith('sess-42', 'operator stop');
  });

  it('reports stopped=false when no container was running (killContainer is a no-op there)', async () => {
    vi.mocked(getSession).mockReturnValue(fakeSession('sess-9'));
    vi.mocked(isContainerRunning).mockReturnValue(false);
    const backends = createDefaultWriteBackends();

    const res = await backends.stopContainer('sess-9', 'rebuild');
    expect(res).toEqual({ sessionFound: true, stopped: false });
    expect(killContainer).toHaveBeenCalledWith('sess-9', 'rebuild');
  });

  it('returns sessionFound=false without calling killContainer for an unknown session', async () => {
    vi.mocked(getSession).mockReturnValue(undefined);
    const backends = createDefaultWriteBackends();

    const res = await backends.stopContainer('ghost', 'r');
    expect(res).toEqual({ sessionFound: false });
    expect(killContainer).not.toHaveBeenCalled();
  });
});

describe('createDefaultWriteBackends — rebuildGroupContainers stops only running containers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('kills exactly the running sessions and returns stoppedCount (2 running + 1 stopped)', async () => {
    vi.mocked(getAgentGroup).mockReturnValue(fakeGroup('g1'));
    vi.mocked(getSessionsByAgentGroup).mockReturnValue([
      fakeSession('sess-run-1'),
      fakeSession('sess-run-2'),
      fakeSession('sess-stopped'),
    ]);
    vi.mocked(isContainerRunning).mockImplementation((id: string) => id === 'sess-run-1' || id === 'sess-run-2');
    const backends = createDefaultWriteBackends();

    const res = await backends.rebuildGroupContainers('g1', 'rebuild after config save');
    expect(res).toEqual({ groupFound: true, stoppedCount: 2 });
    expect(killContainer).toHaveBeenCalledTimes(2);
    expect(killContainer).toHaveBeenCalledWith('sess-run-1', 'rebuild after config save');
    expect(killContainer).toHaveBeenCalledWith('sess-run-2', 'rebuild after config save');
    expect(killContainer).not.toHaveBeenCalledWith('sess-stopped', expect.anything());
  });

  it('returns stoppedCount=0 when the group has no live container (killContainer never called)', async () => {
    vi.mocked(getAgentGroup).mockReturnValue(fakeGroup('g1'));
    vi.mocked(getSessionsByAgentGroup).mockReturnValue([fakeSession('sess-idle')]);
    vi.mocked(isContainerRunning).mockReturnValue(false);
    const backends = createDefaultWriteBackends();

    const res = await backends.rebuildGroupContainers('g1', 'r');
    expect(res).toEqual({ groupFound: true, stoppedCount: 0 });
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('returns groupFound=false without touching sessions for an unknown group', async () => {
    vi.mocked(getAgentGroup).mockReturnValue(undefined);
    const backends = createDefaultWriteBackends();

    const res = await backends.rebuildGroupContainers('ghost', 'r');
    expect(res).toEqual({ groupFound: false });
    expect(getSessionsByAgentGroup).not.toHaveBeenCalled();
    expect(killContainer).not.toHaveBeenCalled();
  });
});

describe('createDefaultWriteBackends — wizard-create rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initDb(':memory:');
    runMigrations(getDb());
  });
  afterEach(() => closeDb());

  function wizardInput(folder: string) {
    return {
      name: `Agent ${folder}`,
      folder,
      channel: 'claude-oauth' as const,
      outlet: null,
      effort: null,
      instructions: null,
    };
  }

  it('keeps a group folder that pre-existed the create when provisioning throws', () => {
    const folder = 'archived-agent';
    const groupPath = join(wizardGroupsDir, folder);
    mkdirSync(groupPath, { recursive: true });
    writeFileSync(join(groupPath, 'CLAUDE.local.md'), 'operator-pinned rules');
    vi.mocked(provisionAgentGroup).mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    expect(() => createDefaultWriteBackends().createAgentViaWizard(wizardInput(folder))).toThrow(/ENOSPC/);
    expect(readFileSync(join(groupPath, 'CLAUDE.local.md'), 'utf8')).toBe('operator-pinned rules');
  });

  it('still removes a folder this create made when provisioning throws', () => {
    const folder = 'fresh-agent';
    const groupPath = join(wizardGroupsDir, folder);
    vi.mocked(provisionAgentGroup).mockImplementation(() => {
      mkdirSync(groupPath, { recursive: true });
      writeFileSync(join(groupPath, 'CLAUDE.local.md'), 'half-written');
      throw new Error('EACCES: permission denied');
    });

    expect(() => createDefaultWriteBackends().createAgentViaWizard(wizardInput(folder))).toThrow(/EACCES/);
    expect(existsSync(groupPath)).toBe(false);
  });
});

vi.mock('../session/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session/session-manager.js')>();
  return { ...actual, openOutboundDb: vi.fn(), inboundDbPath: vi.fn() };
});

describe('createDefaultWriteBackends — cancel current task', () => {
  let state: Record<string, Record<string, unknown>>;
  let requestFile: string;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(getSession).mockReturnValue(fakeSession('session-test'));
    vi.mocked(isContainerRunning).mockReturnValue(true);
    vi.mocked(getActiveContainerIncarnation).mockReturnValue('inc-test');
    const directory = join(wizardGroupsDir, 'cancel-test');
    mkdirSync(directory, { recursive: true });
    vi.mocked(inboundDbPath).mockReturnValue(join(directory, 'inbound.db'));
    requestFile = join(directory, '.host-task-cancel.json');
    state = { current_turn: { classification: 'task', taskId: 'task-test', incarnationId: 'inc-test' } };
    vi.mocked(openOutboundDb).mockImplementation(
      () =>
        ({
          prepare: () => ({ get: (key: string) => (state[key] ? { value: JSON.stringify(state[key]) } : undefined) }),
          close: vi.fn(),
        }) as unknown as ReturnType<typeof openOutboundDb>,
    );
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    undefined,
    { requestId: 'old-request', taskId: 'task-test', incarnationId: 'inc-test', result: 'cancelled' },
    { requestId: 'request-test', taskId: 'other-task', incarnationId: 'inc-test', result: 'cancelled' },
    { requestId: 'request-test', taskId: 'task-test', incarnationId: 'old-incarnation', result: 'cancelled' },
  ])('times out after 15 seconds for missing or mismatched acknowledgement %j', async (ack) => {
    if (ack) state.host_task_cancel_ack = ack;
    const promise = createDefaultWriteBackends().cancelCurrentTask('session-test', 'task-test', 'request-test');
    const rejection = expect(promise).rejects.toMatchObject({
      message: '等待后台任务取消确认超时；尚未确认取消完成。',
      failure: {
        code: 'task_cancel_confirm_timeout',
        message: { key: 'productError.taskCancelConfirmTimeout', params: {} },
      },
    });
    expect(JSON.parse(readFileSync(requestFile, 'utf8'))).toEqual({
      requestId: 'request-test',
      sessionId: 'session-test',
      taskId: 'task-test',
      incarnationId: 'inc-test',
    });
    await vi.advanceTimersByTimeAsync(14_900);
    expect(existsSync(requestFile)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(existsSync(requestFile)).toBe(false);
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('accepts only a matching acknowledgement and removes its own request', async () => {
    state.host_task_cancel_ack = {
      requestId: 'request-test',
      taskId: 'task-test',
      incarnationId: 'inc-test',
      result: 'cancelled',
    };
    await expect(
      createDefaultWriteBackends().cancelCurrentTask('session-test', 'task-test', 'request-test'),
    ).resolves.toEqual({ sessionFound: true, current: true, cancelled: true });
    expect(existsSync(requestFile)).toBe(false);
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('does not delete another request when it times out', async () => {
    const promise = createDefaultWriteBackends().cancelCurrentTask('session-test', 'task-test', 'request-test');
    const rejection = expect(promise).rejects.toBeInstanceOf(ProductError);
    writeFileSync(requestFile, JSON.stringify({ requestId: 'next-request' }));
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
    expect(JSON.parse(readFileSync(requestFile, 'utf8'))).toEqual({ requestId: 'next-request' });
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('returns no-op when the task finishes during the wait', async () => {
    const promise = createDefaultWriteBackends().cancelCurrentTask('session-test', 'task-test', 'request-test');
    state.current_turn = { classification: 'chat', incarnationId: 'inc-test' };
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(promise).resolves.toEqual({ sessionFound: true, current: false, cancelled: false });
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('returns no-op for a replacement incarnation without cancelling its work', async () => {
    const promise = createDefaultWriteBackends().cancelCurrentTask('session-test', 'task-test', 'request-test');
    vi.mocked(getActiveContainerIncarnation).mockReturnValue('next-incarnation');
    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toEqual({ sessionFound: true, current: false, cancelled: false });
    expect(existsSync(requestFile)).toBe(false);
    expect(killContainer).not.toHaveBeenCalled();
  });

  it('does not request cancellation for a missing session or a different current task', async () => {
    vi.mocked(getSession).mockReturnValue(undefined);
    await expect(
      createDefaultWriteBackends().cancelCurrentTask('missing', 'task-test', 'request-test'),
    ).resolves.toEqual({ sessionFound: false });
    vi.mocked(getSession).mockReturnValue(fakeSession('session-test'));
    state.current_turn.taskId = 'next-task';
    await expect(
      createDefaultWriteBackends().cancelCurrentTask('session-test', 'task-test', 'request-test'),
    ).resolves.toEqual({ sessionFound: true, current: false, cancelled: false });
    expect(killContainer).not.toHaveBeenCalled();
  });
});

describe('createDefaultWriteBackends — deletion snapshot and liveness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    initDb(':memory:');
    runMigrations(getDb());
  });
  afterEach(() => closeDb());

  it('recomputes live containers while retaining the original group row and real dependency counts', () => {
    const group = fakeGroup('delete-demo');
    getDb()
      .prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)')
      .run(group.id, group.name, group.folder, group.created_at);
    const sessions = [fakeSession('demo-one'), fakeSession('demo-two')].map((session, index): Session => ({
      ...session,
      status: index === 1 ? 'closed' : 'active',
      agent_group_id: group.id,
    }));
    for (const session of sessions)
      getDb()
        .prepare('INSERT INTO sessions (id, agent_group_id, status, created_at) VALUES (?, ?, ?, ?)')
        .run(session.id, session.agent_group_id, session.status, session.created_at);
    vi.mocked(getAgentGroup).mockReturnValue(group);
    vi.mocked(getSessionsByAgentGroup).mockReturnValue(sessions);
    vi.mocked(isContainerRunning).mockReturnValue(false);
    const backends = createDefaultWriteBackends();
    expect(backends.loadGroupForDelete(group.id)).toMatchObject({
      group,
      name: group.name,
      folder: group.folder,
      dependencies: { sessions: 2, members: 0 },
      hasLiveContainer: false,
    });
    vi.mocked(isContainerRunning).mockImplementation((id) => id === 'demo-two');
    expect(backends.loadGroupForDelete(group.id)).toMatchObject({
      group,
      dependencies: { sessions: 2 },
      hasLiveContainer: true,
    });
    expect(getSessionsByAgentGroup).toHaveBeenCalledTimes(2);
    expect(killContainer).not.toHaveBeenCalled();
  });
});

describe('extension-provided write operations', () => {
  it('runs widget delete through the providing extension and names a missing provider', async () => {
    const deleteWidget = vi.fn(() => ({ found: true, alreadyDeleted: false, title: 'Chart' }));
    expect(createDefaultWriteBackends({ deleteWidget }).deleteWidget('w1')).toEqual({
      widgetFound: true,
      alreadyDeleted: false,
      title: 'Chart',
    });
    expect(deleteWidget).toHaveBeenCalledWith('w1');
    expect(() => createDefaultWriteBackends({}).deleteWidget('w1')).toThrow(/deleteWidget/);
  });

  it('resolves the session before handing a suggested job to the providing extension', async () => {
    const session = { id: 's1', agent_group_id: 'g1' } as ReturnType<typeof getSession>;
    vi.mocked(getSession).mockReturnValueOnce(session).mockReturnValueOnce(undefined);
    const acceptSuggestedJob = vi.fn(async () => undefined);
    const backends = createDefaultWriteBackends({ acceptSuggestedJob });
    expect(await backends.acceptSuggestedJob('s1', 'sg1')).toEqual({ sessionFound: true });
    expect(acceptSuggestedJob).toHaveBeenCalledWith(session, 'sg1');
    expect(await backends.acceptSuggestedJob('missing', 'sg1')).toEqual({ sessionFound: false });
  });
});

describe('createDefaultWriteBackends — panel backup', () => {
  it('leaves the Chronicle and Feed databases to the command-line backup', () => {
    const result = createDefaultWriteBackends().runBackup();
    expect(result).toMatchObject({ ok: true, severity: 'pass' });
    expect(vi.mocked(runBackup)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runBackup).mock.calls[0][1]).toEqual({ featureDatabases: [] });
  });
});
