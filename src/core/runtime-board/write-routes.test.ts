import { ProductError } from '../../shared/i18n/product-errors.js';
import { describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { renderMessage } from '../../shared/i18n/render.js';
import { translationResources } from '../../shared/i18n/resources.js';
import type { MessageRef } from '../../shared/i18n/messages.js';

import {
  RuntimeBoardWriteRouter,
  type GroupDeleteInfo,
  type RuntimeBoardWriteBackends,
  type WriteOpReceipt,
} from './write-routes.js';
import type { RecordAuditEventInput } from '../../shared/db/audit-events.js';
import type { GroupConfigView } from './group-config-read.js';

const CODEX_ROUTES = { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth' as const, model: 'm' } } };
const CLAUDE_ROUTES = {
  defaultRoute: 'primary',
  routes: { primary: { channel: 'claude-oauth' as const, model: 'm' } },
};

function makeBackends(over: Partial<RuntimeBoardWriteBackends> = {}): RuntimeBoardWriteBackends {
  return {
    cancelDelivery: vi.fn(async () => ({ sessionFound: true })),
    retryDeliveryNow: vi.fn(async () => ({ sessionFound: true, touched: true })),
    acceptSuggestedJob: vi.fn(async () => ({ sessionFound: true })),
    dismissSuggestedJob: vi.fn(async () => ({ sessionFound: true })),
    runBackup: vi.fn(() => ({ ok: true, severity: 'pass', reason: 'backed up 3 files' })),
    getBackupStatus: vi.fn(() => ({ backups: [] })),
    getSpawnPauseState: vi.fn(() => ({
      paused: false,
      reason: null,
      actorKind: 'system',
      actorId: null,
      updatedAt: '2026-07-03T00:00:00.000Z',
    })),
    setSpawnPause: vi.fn((paused: boolean, actorId: string, reason: string | null) => ({
      paused,
      reason,
      actorKind: 'user',
      actorId,
      updatedAt: '2026-07-03T01:00:00.000Z',
    })),
    stopContainer: vi.fn(async () => ({ sessionFound: true, stopped: true })),
    cancelCurrentTask: vi.fn(async () => ({ sessionFound: true, current: true, cancelled: true })),
    rebuildGroupContainers: vi.fn(async () => ({ groupFound: true, stoppedCount: 2 })),
    loadGroupConfig: vi.fn(() => null),
    saveGroupConfig: vi.fn(() => undefined),
    createAgentViaWizard: vi.fn(() => ({ created: true, agentGroupId: 'ag-new' })),
    loadGroupForDelete: vi.fn(() => null),
    deleteAgentGroupCascade: vi.fn(() => undefined),
    deleteWidget: vi.fn(() => ({ widgetFound: true, alreadyDeleted: false, title: 'CPU chart' })),
    setGroupArchived: vi.fn(() => ({ groupFound: true, archivedAt: '2026-08-02T00:00:00.000Z' })),
    setIssueAck: vi.fn(() => ({ until: '2026-08-10T00:00:00.000Z', reason: null })),
    ...over,
  };
}

function makeRouter(over: Partial<RuntimeBoardWriteBackends> = {}) {
  const audit: RecordAuditEventInput[] = [];
  const receipts: WriteOpReceipt[] = [];
  const backends = makeBackends(over);
  const router = new RuntimeBoardWriteRouter({
    backends,
    recordAudit: (input) => audit.push(input),
    publishReceipt: (r) => receipts.push(r),
  });
  return { router, audit, receipts, backends };
}

const ACTOR = 'operator';

describe('Problems operation presentation', () => {
  it('localizes six operations without changing confirmation, effects or receipt replay', async () => {
    const zh = i18next.createInstance(),
      en = i18next.createInstance();
    await Promise.all([
      zh.init({ resources: translationResources, lng: 'zh-CN', interpolation: { escapeValue: false } }),
      en.init({ resources: translationResources, lng: 'en', interpolation: { escapeValue: false } }),
    ]);
    const cases: Array<{
      path: string;
      confirm?: boolean;
      overrides?: Partial<RuntimeBoardWriteBackends>;
      body?: Record<string, unknown>;
      key: string;
    }> = [
      { path: '/sessions/s/delivery/m/cancel', confirm: true, key: 'operation.result.deliveryCancel' },
      ...[true, false].map((touched) => ({
        path: '/sessions/s/delivery/m/retry-now',
        overrides: { retryDeliveryNow: vi.fn(async () => ({ sessionFound: true, touched })) },
        key: touched ? 'operation.result.deliveryRetry' : 'operation.result.deliveryRetryUnchanged',
      })),
      ...[true, false].map((stopped) => ({
        path: '/sessions/s/stop-container',
        confirm: true,
        overrides: { stopContainer: vi.fn(async () => ({ sessionFound: true, stopped })) },
        key: stopped ? 'operation.result.stopContainer' : 'operation.result.stopContainerIdle',
      })),
      ...[true, false].map((cancelled) => ({
        path: '/sessions/s/tasks/t/cancel-current',
        confirm: true,
        overrides: { cancelCurrentTask: vi.fn(async () => ({ sessionFound: true, current: cancelled, cancelled })) },
        key: cancelled ? 'operation.result.cancelCurrentTask' : 'operation.result.cancelCurrentTaskIdle',
      })),
      ...[0, 1, 3].map((stoppedCount) => ({
        path: '/groups/g/rebuild',
        confirm: true,
        overrides: { rebuildGroupContainers: vi.fn(async () => ({ groupFound: true, stoppedCount })) },
        key: stoppedCount ? 'operation.result.groupRebuild' : 'operation.result.groupRebuildIdle',
      })),
      ...[null, '2026-09-20T00:00:00.000Z'].flatMap((until) =>
        [null, 'Original note'].map((reason) => ({
          path: '/issues/problem-1/ack',
          body: { until, reason },
          overrides: { setIssueAck: vi.fn(() => ({ until, reason })) },
          key: `operation.result.issueAck${until === null ? 'Cleared' : 'Set'}${reason ? 'Reason' : ''}`,
        })),
      ),
    ];
    for (const scenario of cases) {
      const { router, audit, receipts } = makeRouter(scenario.overrides);
      const request = {
        method: 'POST',
        pathname: `/api/runtime-board${scenario.path}`,
        actorId: ACTOR,
        body: { ...scenario.body, opId: 'presentation-test' },
      };
      let result = await router.handle(request);
      if (scenario.confirm) {
        const preview = result?.body as {
          requiresConfirm: boolean;
          summary: string;
          summaryMessage: MessageRef;
          opId: string;
        };
        expect(preview.requiresConfirm).toBe(true);
        expect(preview.summary.length).toBeGreaterThan(0);
        expect(preview.opId).toBe('presentation-test');
        expect(renderMessage(zh, preview.summaryMessage)).toMatch(/[\u4e00-\u9fff]/);
        expect(renderMessage(en, preview.summaryMessage)).not.toMatch(/[\u4e00-\u9fff]/);
        expect(audit).toHaveLength(0);
        expect(receipts).toHaveLength(0);
        result = await router.handle({ ...request, body: { ...request.body, confirm: true } });
      }
      const body = result?.body as { ok: boolean; summary: string; summaryMessage: MessageRef };
      expect(body.ok).toBe(true);
      expect(body.summary.length).toBeGreaterThan(0);
      expect(body.summaryMessage.key).toBe(scenario.key);
      expect(renderMessage(zh, body.summaryMessage)).toMatch(/[\u4e00-\u9fff]/);
      expect(renderMessage(en, body.summaryMessage)).not.toMatch(/[\u4e00-\u9fff]/);
      expect(renderMessage(zh, body.summaryMessage)).not.toContain('no-op');
      expect(audit).toHaveLength(2);
      expect(receipts).toHaveLength(1);
      expect(receipts[0].opId).toBe('presentation-test');
      expect(
        await router.handle({ ...request, body: { ...request.body, ...(scenario.confirm ? { confirm: true } : {}) } }),
      ).toEqual(result);
      expect(audit).toHaveLength(2);
      expect(receipts).toHaveLength(1);
    }
  });
});

describe('RuntimeBoardWriteRouter — framework', () => {
  it('returns null for a non-write path so the server falls through to GET dispatch', async () => {
    const { router } = makeRouter();
    const result = await router.handle({
      method: 'GET',
      pathname: '/api/runtime-board/snapshot',
      body: {},
      actorId: ACTOR,
    });
    expect(result).toBeNull();

    const retiredKanban = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/kanban/board_self/pause',
      body: { on: true },
      actorId: ACTOR,
    });
    expect(retiredKanban).toBeNull();
  });

  it('405s a known write path reached with the wrong verb', async () => {
    const { router } = makeRouter();
    const result = await router.handle({
      method: 'PUT',
      pathname: '/api/runtime-board/sessions/s1/delivery/m1/retry-now',
      body: {},
      actorId: ACTOR,
    });
    expect(result?.status).toBe(405);
  });

  it('audits a successful retry-now with actor_kind=user and maps touched→retried', async () => {
    const { router, audit, receipts, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/sess-1/delivery/msg-9/retry-now',
      body: {},
      actorId: ACTOR,
    });
    expect(result).toMatchObject({ status: 200, body: { ok: true, retried: true } });
    expect(backends.retryDeliveryNow).toHaveBeenCalledWith('sess-1', 'msg-9');

    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ status: 'requested', action: 'runtime_board.delivery.retry_now' });
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      actorId: ACTOR,
      action: 'runtime_board.delivery.retry_now',
      status: 'succeeded',
      targetKind: 'delivery',
      targetId: 'msg-9',
      sessionId: 'sess-1',
    });
    expect(audit[0]?.operationId).toBeTruthy();
    expect(audit.at(-1)?.operationId).toBe(audit[0]?.operationId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ action: 'runtime_board.delivery.retry_now', status: 'succeeded' });
  });

  it('does not execute a backend mutation when the requested audit append fails', async () => {
    const backends = makeBackends();
    const router = new RuntimeBoardWriteRouter({
      backends,
      recordAudit: () => {
        throw new Error('audit store unavailable');
      },
    });
    await expect(
      router.handle({
        method: 'POST',
        pathname: '/api/runtime-board/sessions/sess-1/delivery/msg-9/retry-now',
        body: {},
        actorId: ACTOR,
      }),
    ).rejects.toThrow('audit store unavailable');
    expect(backends.retryDeliveryNow).not.toHaveBeenCalled();
  });

  it('resolves accept-suggested-job session-scoped and forwards to the backend', async () => {
    const { router, audit, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/feed_agent-sess/suggested-jobs/sug-7/accept',
      body: {},
      actorId: ACTOR,
    });
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(backends.acceptSuggestedJob).toHaveBeenCalledWith('feed_agent-sess', 'sug-7');
    expect(audit.at(-1)!).toMatchObject({
      action: 'runtime_board.suggested_job.accept',
      targetId: 'sug-7',
      sessionId: 'feed_agent-sess',
      status: 'succeeded',
    });
  });

  it('404s (and audits failed) when the session id does not resolve', async () => {
    const { router, audit } = makeRouter({
      acceptSuggestedJob: vi.fn(async () => ({ sessionFound: false })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/ghost/suggested-jobs/sug-1/accept',
      body: {},
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({ ok: false, error: 'session_not_found' });
    expect(audit.at(-1)!).toMatchObject({ status: 'failed', action: 'runtime_board.suggested_job.accept' });
  });

  it('requiresConfirm two-step: a destructive cancel is not executed on the first call', async () => {
    const { router, audit, backends } = makeRouter();
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/delivery/m1/cancel',
      body: { opId: 'op-cancel-1' },
      actorId: ACTOR,
    });
    expect(first?.status).toBe(200);
    expect(first?.body).toMatchObject({ requiresConfirm: true });
    expect((first?.body as { summary: string }).summary).toContain('cannot be undone');
    expect(backends.cancelDelivery).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);

    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/delivery/m1/cancel',
      body: { opId: 'op-cancel-1', confirm: true },
      actorId: ACTOR,
    });
    expect(second).toMatchObject({ status: 200, body: { ok: true } });
    expect(backends.cancelDelivery).toHaveBeenCalledTimes(1);
    expect(backends.cancelDelivery).toHaveBeenCalledWith('s1', 'm1', expect.any(String));
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.delivery.cancel', status: 'succeeded' });
  });

  it('idempotency: replaying the same opId returns the first result without re-executing', async () => {
    const { router, audit, backends } = makeRouter();
    const body = { opId: 'op-dismiss-1' };
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/suggested-jobs/sug-1/dismiss',
      body,
      actorId: ACTOR,
    });
    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/suggested-jobs/sug-1/dismiss',
      body,
      actorId: ACTOR,
    });
    expect(second).toEqual(first);
    expect(backends.dismissSuggestedJob).toHaveBeenCalledTimes(1);
    expect(audit).toHaveLength(2);
  });

  it('idempotency is namespaced by op: the same opId reused across two ops does NOT suppress the second', async () => {
    const { router, backends } = makeRouter();
    const opId = 'shared-op-1';
    await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/delivery/m1/retry-now',
      body: { opId },
      actorId: ACTOR,
    });
    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/suggested-jobs/sug-1/dismiss',
      body: { opId },
      actorId: ACTOR,
    });
    expect(second).toEqual({ status: 200, body: { ok: true } });
    expect(backends.retryDeliveryNow).toHaveBeenCalledTimes(1);
    expect(backends.dismissSuggestedJob).toHaveBeenCalledTimes(1);
  });

  it('maps a backup block-severity result to 500 + a failed audit', async () => {
    const { router, audit } = makeRouter({
      runBackup: vi.fn(() => ({ ok: false, severity: 'block', reason: 'sqlite3 not found' })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/backup',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(500);
    expect(result?.body).toMatchObject({ ok: false, error: 'sqlite3 not found' });
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.backup', status: 'failed' });
  });

  it('runs a confirmed backup and reports the workflow result', async () => {
    const { router, audit } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/backup',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({ ok: true, severity: 'pass' });
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.backup', status: 'succeeded' });
  });

  it('serves GET backup/status without a body', async () => {
    const { router } = makeRouter({
      getBackupStatus: vi.fn(() => ({
        backups: [
          { name: 'nanoclaw-backup-20260702-120000.tar.gz', sizeBytes: 1024, createdAt: '2026-07-02T12:00:00.000Z' },
        ],
      })),
    });
    const result = await router.handle({
      method: 'GET',
      pathname: '/api/runtime-board/backup/status',
      body: {},
      actorId: ACTOR,
    });
    expect(result?.status).toBe(200);
    expect((result?.body as { backups: unknown[] }).backups).toHaveLength(1);
  });
});

function groupView(over: Partial<GroupConfigView['container']> = {}): GroupConfigView {
  return {
    agentGroupId: 'g1',
    name: 'Group One',
    folder: 'group_one',
    hasConfigRow: true,
    updatedAt: null,
    container: {
      runtimeRoutes: null,
      effort: null,
      imageTag: null,
      assistantName: null,
      maxMessagesPerPrompt: null,
      cliScope: 'group',
      skills: 'all',
      mcpTools: null,
      mcpServers: {},
      packagesApt: [],
      packagesNpm: [],
      additionalMounts: [],
      ...over,
    },
    flags: {
      skillUsageRetentionDays: 90,
      agentlyMailEnabled: false,
    },
    archivedAt: null,
    revision: { id: null, number: null, savedAt: null, savedBy: null },
  };
}

describe('RuntimeBoardWriteRouter — group-config save', () => {
  it('404s (no audit) when the agent group is unknown', async () => {
    const { router, audit } = makeRouter({ loadGroupConfig: vi.fn(() => null) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/ghost',
      body: { config: { effort: 'high' } },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({ error: 'group_not_found' });
    expect(audit).toHaveLength(0);
  });

  it('400s (no audit, no save) when the payload is structurally illegal', async () => {
    const { router, audit, backends } = makeRouter({ loadGroupConfig: vi.fn(() => groupView()) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body: { config: { effort: 'turbo' } },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(400);
    expect(backends.saveGroupConfig).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });

  it('requiresConfirm on a channel change; nothing saved or audited on the prompt', async () => {
    const { router, audit, backends } = makeRouter({
      loadGroupConfig: vi.fn(() => groupView({ runtimeRoutes: CODEX_ROUTES })),
    });
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body: { config: { runtimeRoutes: CLAUDE_ROUTES }, opId: 'op-cfg-1' },
      actorId: ACTOR,
    });
    expect(first?.body).toMatchObject({ requiresConfirm: true });
    expect((first?.body as { summary: string }).summary).toContain('运行路由');
    expect(backends.saveGroupConfig).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);

    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body: { config: { runtimeRoutes: CLAUDE_ROUTES }, opId: 'op-cfg-1', confirm: true },
      actorId: ACTOR,
    });
    expect(second?.status).toBe(200);
    expect(second?.body).toMatchObject({ ok: true, effective: 'next-spawn' });
    expect(backends.saveGroupConfig).toHaveBeenCalledTimes(1);
    expect(backends.saveGroupConfig).toHaveBeenCalledWith(
      'g1',
      expect.objectContaining({ runtimeRoutes: CLAUDE_ROUTES }),
      { actorId: ACTOR, operationId: 'op-cfg-1' },
      undefined,
    );
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      action: 'runtime_board.group_config.save',
      status: 'succeeded',
      targetKind: 'agent_group',
      targetId: 'g1',
    });
    expect((audit.at(-1)!.summary ?? '').includes('runtimeRoutes')).toBe(true);
  });

  it('saves a non-sensitive edit without a confirm step and reports effective=next-spawn', async () => {
    const { router, receipts, backends } = makeRouter({ loadGroupConfig: vi.fn(() => groupView()) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body: { config: { effort: 'high' } },
      actorId: ACTOR,
    });
    expect(result).toEqual({
      status: 200,
      body: { ok: true, effective: 'next-spawn', revisionId: null, revisionNumber: null },
    });
    expect(backends.saveGroupConfig).toHaveBeenCalledWith(
      'g1',
      expect.objectContaining({ scalars: { effort: 'high' } }),
      { actorId: ACTOR, operationId: expect.any(String) },
      undefined,
    );
    expect(receipts[0]).toMatchObject({
      action: 'runtime_board.group_config.save',
      status: 'succeeded',
      targetId: 'g1',
    });
  });

  it('idempotency: a replayed opId returns the first save result without re-saving', async () => {
    const { router, backends } = makeRouter({ loadGroupConfig: vi.fn(() => groupView()) });
    const body = { config: { effort: 'high' }, opId: 'op-cfg-2' };
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body,
      actorId: ACTOR,
    });
    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body,
      actorId: ACTOR,
    });
    expect(second).toEqual(first);
    expect(backends.saveGroupConfig).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeBoardWriteRouter — wizard create', () => {
  it('POST /groups provisions a group (201) with one succeeded audit + receipt', async () => {
    const create = vi.fn(() => ({ created: true, agentGroupId: 'ag-42' }));
    const { router, audit, receipts, backends } = makeRouter({ createAgentViaWizard: create });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups',
      body: { config: { name: 'Research Bot', channel: 'codex-oauth', effort: 'high' } },
      actorId: ACTOR,
    });
    expect(result).toEqual({
      status: 201,
      body: { ok: true, agentGroupId: 'ag-42', effective: 'next-spawn' },
    });
    expect(backends.createAgentViaWizard).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Research Bot', folder: 'research-bot', channel: 'codex-oauth', effort: 'high' }),
    );
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      action: 'runtime_board.agent_group.create',
      status: 'succeeded',
      targetKind: 'agent_group',
      targetId: 'ag-42',
    });
    expect(receipts[0]).toMatchObject({ action: 'runtime_board.agent_group.create', status: 'succeeded' });
  });

  it('rejects illegal input with 400 and does not provision or audit', async () => {
    const { router, audit, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups',
      body: { config: { name: '   ' } },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(400);
    expect(backends.createAgentViaWizard).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });

  it('maps a name/folder collision to 409 and audits it as failed', async () => {
    const create = vi.fn(() => ({ created: false, agentGroupId: null, error: 'folder "bot" already exists' }));
    const { router, audit } = makeRouter({ createAgentViaWizard: create });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups',
      body: { config: { name: 'Bot', folder: 'bot' } },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(409);
    expect(result?.body).toMatchObject({ ok: false });
    expect(audit.at(-1)!).toMatchObject({
      action: 'runtime_board.agent_group.create',
      status: 'failed',
      targetId: null,
    });
  });

  it('idempotency: a replayed opId returns the first result without re-provisioning', async () => {
    const create = vi.fn(() => ({ created: true, agentGroupId: 'ag-99' }));
    const { router, backends } = makeRouter({ createAgentViaWizard: create });
    const body = { config: { name: 'Once' }, opId: 'op-create-1' };
    const first = await router.handle({ method: 'POST', pathname: '/api/runtime-board/groups', body, actorId: ACTOR });
    const second = await router.handle({ method: 'POST', pathname: '/api/runtime-board/groups', body, actorId: ACTOR });
    expect(second).toEqual(first);
    expect(backends.createAgentViaWizard).toHaveBeenCalledTimes(1);
  });
});

function deleteInfo(over: Partial<GroupDeleteInfo> = {}): GroupDeleteInfo {
  return {
    group: { id: 'g1', name: 'Research Bot', folder: 'research_bot', created_at: '2026-07-01T00:00:00.000Z' },
    name: 'Research Bot',
    folder: 'research_bot',
    dependencies: {
      boundChannels: 2,
      sessions: 5,
      activeSessions: 1,
      lastActive: null,
      destinationsOutbound: 1,
      destinationsInbound: 0,
      members: 3,
      scopedRoles: 1,
      logicalChannels: 2,
      pendingSenderApprovals: 0,
    },
    hasLiveContainer: false,
    ...over,
  };
}

describe('RuntimeBoardWriteRouter — group delete', () => {
  it('404s (no audit, no delete) when the group is unknown', async () => {
    const { router, audit, backends } = makeRouter({ loadGroupForDelete: vi.fn(() => null) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/ghost/delete',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({ error: 'group_not_found' });
    expect(backends.deleteAgentGroupCascade).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });

  it('guardrail #1: 409s a group with a live container without deleting or auditing (no auto-stop)', async () => {
    const { router, audit, backends } = makeRouter({
      loadGroupForDelete: vi.fn(() => deleteInfo({ hasLiveContainer: true })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(409);
    expect(result?.body).toMatchObject({
      error: 'group_has_live_container',
      detail: 'This group has a running container. Stop it first (stop-container), then delete.',
      detailMessage: { key: 'groups.deleteLiveContainer', params: {} },
    });
    expect(backends.deleteAgentGroupCascade).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });

  it('guardrail #2: requiresConfirm returns a destruction-scope summary; nothing deleted or audited', async () => {
    const { router, audit, backends } = makeRouter({ loadGroupForDelete: vi.fn(() => deleteInfo()) });
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body: { opId: 'op-del-1' },
      actorId: ACTOR,
    });
    expect(first?.status).toBe(200);
    expect(first?.body).toMatchObject({
      requiresConfirm: true,
      summaryMessage: {
        key: 'groups.deleteConfirmSummary',
        params: {
          name: 'Research Bot',
          folder: 'research_bot',
          sessionFolder: 'research_bot',
          promptFolder: 'research_bot',
          sessions: 5,
          boundChannels: 2,
          logicalChannels: 2,
          members: 3,
          scopedRoles: 1,
          destinations: 1,
        },
      },
    });
    const summary = (first?.body as { summary: string }).summary;
    expect(summary).toBe(
      '将永久删除组「Research Bot」(folder research_bot)及其中央登记,5 条会话记录,2 个话题绑定,2 个逻辑频道,3 个成员/1 个作用域角色,1 条 a2a destination。此操作不可撤销。磁盘转录保留于 data/v2-sessions/research_bot/;chronicle 事实、NMEM 记忆、audit 留痕、groups/research_bot/ 提示文件均保留(即归档)。',
    );
    expect(summary).toContain('5 条会话记录');
    expect(summary).toContain('2 个话题绑定');
    expect(summary).toContain('data/v2-sessions/research_bot/');
    expect(backends.deleteAgentGroupCascade).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });

  it('guardrail #3/#4: deletes on confirm with one succeeded audit carrying the group snapshot + counts', async () => {
    const info = deleteInfo();
    const { router, audit, receipts, backends } = makeRouter({ loadGroupForDelete: vi.fn(() => info) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result).toMatchObject({
      status: 200,
      body: {
        ok: true,
        deleted: true,
        summaryMessage: { key: 'groups.deleteSucceeded', params: { name: 'Research Bot', folder: 'research_bot' } },
      },
    });
    expect(backends.deleteAgentGroupCascade).toHaveBeenCalledWith('g1');
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      action: 'runtime_board.agent_group.delete',
      status: 'succeeded',
      targetKind: 'agent_group',
      targetId: 'g1',
    });
    expect(audit.at(-1)!.metadata).toMatchObject({
      group: { id: 'g1', folder: 'research_bot' },
      dependencies: { sessions: 5, boundChannels: 2 },
    });
    expect(audit[0]!.summary).toContain('Requested deletion of agent group');
    expect(audit[0]!.summary).not.toContain('Deleted agent group');
    expect(audit.at(-1)!.summary).toContain('Deleted agent group');
    expect(receipts[0]).toMatchObject({ action: 'runtime_board.agent_group.delete', status: 'succeeded' });
  });

  it('maps a cascade failure to 500 + a failed audit', async () => {
    const { router, audit } = makeRouter({
      loadGroupForDelete: vi.fn(() => deleteInfo()),
      deleteAgentGroupCascade: vi.fn(() => {
        throw new Error('FOREIGN KEY constraint failed');
      }),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(500);
    expect(result?.body).toMatchObject({
      ok: false,
      errorCode: 'group_delete_failed',
      errorMessage: { key: 'productError.groupDeleteFailed', params: { group: 'g1' } },
    });
    expect(JSON.stringify(result?.body)).not.toContain('FOREIGN KEY');
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.agent_group.delete', status: 'failed' });
    expect(audit.at(-1)!.summary).toContain('FAILED to delete agent group');
    expect(audit.at(-1)!.summary).toContain('left in place');
  });

  it('idempotency: a replayed confirmed delete opId returns the first result without re-deleting', async () => {
    const { router, backends } = makeRouter({ loadGroupForDelete: vi.fn(() => deleteInfo()) });
    const body = { opId: 'op-del-2', confirm: true };
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body,
      actorId: ACTOR,
    });
    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body,
      actorId: ACTOR,
    });
    expect(second).toEqual(first);
    expect(backends.deleteAgentGroupCascade).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeBoardWriteRouter — global spawn pause', () => {
  it('GET status reads the singleton state without auditing', async () => {
    const { router, audit, backends } = makeRouter({
      getSpawnPauseState: vi.fn(() => ({
        paused: true,
        reason: 'incident-42',
        actorKind: 'user',
        actorId: 'operator',
        updatedAt: '2026-07-03T02:00:00.000Z',
      })),
    });
    const result = await router.handle({
      method: 'GET',
      pathname: '/api/runtime-board/spawn-pause',
      body: {},
      actorId: ACTOR,
    });
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({ ok: true, paused: true, reason: 'incident-42' });
    expect(backends.getSpawnPauseState).toHaveBeenCalledTimes(1);
    expect(audit).toHaveLength(0);
  });

  it('POST {on:true, reason} flips the switch, audits actor_kind=user succeeded, echoes state + receipt', async () => {
    const { router, audit, receipts, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/spawn-pause',
      body: { on: true, reason: 'incident-42' },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({ ok: true, paused: true, reason: 'incident-42', actorId: ACTOR });
    expect(backends.setSpawnPause).toHaveBeenCalledWith(true, ACTOR, 'incident-42');
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      actorId: ACTOR,
      action: 'runtime_board.spawn_pause.set',
      status: 'succeeded',
      targetKind: 'spawn_pause',
    });
    expect((audit.at(-1)!.summary ?? '').includes('paused')).toBe(true);
    expect(receipts[0]).toMatchObject({ action: 'runtime_board.spawn_pause.set', status: 'succeeded' });
  });

  it('POST {on:false} resumes with a null reason and no confirm step (reversible)', async () => {
    const { router, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/spawn-pause',
      body: { on: false },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(200);
    expect(result?.body).toMatchObject({ ok: true, paused: false });
    expect(backends.setSpawnPause).toHaveBeenCalledWith(false, ACTOR, null);
  });

  it('400s (audited failed) when `on` is not a boolean', async () => {
    const { router, audit, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/spawn-pause',
      body: { on: 'yes' },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(400);
    expect(backends.setSpawnPause).not.toHaveBeenCalled();
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.spawn_pause.set', status: 'failed' });
  });

  it('idempotency: a replayed opId returns the first result without re-flipping', async () => {
    const { router, backends } = makeRouter();
    const body = { on: true, opId: 'op-pause-1' };
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/spawn-pause',
      body,
      actorId: ACTOR,
    });
    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/spawn-pause',
      body,
      actorId: ACTOR,
    });
    expect(second).toEqual(first);
    expect(backends.setSpawnPause).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeBoardWriteRouter — stop container', () => {
  it('confirm-gates cancelling one current task and emits its receipt', async () => {
    const { router, backends, receipts } = makeRouter();
    const path = '/api/runtime-board/sessions/s1/tasks/t1/cancel-current';
    const first = await router.handle({ method: 'POST', pathname: path, body: { opId: 'cancel-1' }, actorId: ACTOR });
    expect(first?.body).toMatchObject({ requiresConfirm: true });
    expect(backends.cancelCurrentTask).not.toHaveBeenCalled();
    const confirmed = await router.handle({
      method: 'POST',
      pathname: path,
      body: { opId: 'cancel-1', confirm: true },
      actorId: ACTOR,
    });
    expect(confirmed?.body).toMatchObject({ ok: true, cancelled: true });
    expect(backends.cancelCurrentTask).toHaveBeenCalledWith('s1', 't1', 'cancel-1');
    expect(receipts.at(-1)).toMatchObject({
      action: 'runtime_board.task.cancel_current',
      status: 'succeeded',
      targetId: 't1',
    });
  });

  it('reports a missing session without publishing a success receipt', async () => {
    const { router, receipts } = makeRouter({
      cancelCurrentTask: vi.fn(async () => ({ sessionFound: false, current: false, cancelled: false })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/missing/tasks/t1/cancel-current',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ action: 'runtime_board.task.cancel_current', status: 'failed' });
  });
  it('keeps an already-ended target as a successful no-op', async () => {
    const { router, receipts } = makeRouter({
      cancelCurrentTask: vi.fn(async () => ({ sessionFound: true, current: false, cancelled: false })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/s1/tasks/ended/cancel-current',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.body).toMatchObject({ ok: true, cancelled: false, current: false });
    expect(receipts.at(-1)).toMatchObject({ action: 'runtime_board.task.cancel_current', status: 'succeeded' });
  });
  it('requiresConfirm two-step: nothing stopped or audited on the first call', async () => {
    const { router, audit, backends } = makeRouter();
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/sess-42/stop-container',
      body: { opId: 'op-stop-1' },
      actorId: ACTOR,
    });
    expect(first?.status).toBe(200);
    expect(first?.body).toMatchObject({ requiresConfirm: true });
    expect((first?.body as { summary: string }).summary).toContain('interrupts any in-flight turn');
    expect(backends.stopContainer).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);

    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/sess-42/stop-container',
      body: { opId: 'op-stop-1', confirm: true },
      actorId: ACTOR,
    });
    expect(second).toMatchObject({ status: 200, body: { ok: true, stopped: true } });
    expect(backends.stopContainer).toHaveBeenCalledWith('sess-42', expect.any(String));
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      actorId: ACTOR,
      action: 'runtime_board.session.stop_container',
      status: 'succeeded',
      targetKind: 'session',
      targetId: 'sess-42',
      sessionId: 'sess-42',
    });
  });

  it('forwards a caller-supplied reason to the backend', async () => {
    const { router, backends } = makeRouter();
    await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/sess-9/stop-container',
      body: { confirm: true, reason: 'rebuild' },
      actorId: ACTOR,
    });
    expect(backends.stopContainer).toHaveBeenCalledWith('sess-9', 'rebuild');
  });

  it('reports stopped=false when the session had no live container (still succeeds)', async () => {
    const { router, audit } = makeRouter({
      stopContainer: vi.fn(async () => ({ sessionFound: true, stopped: false })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/sess-idle/stop-container',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result).toMatchObject({ status: 200, body: { ok: true, stopped: false } });
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.session.stop_container', status: 'succeeded' });
    expect((audit.at(-1)!.summary ?? '').includes('no live container')).toBe(true);
  });

  it('404s (audited failed) when the session id does not resolve', async () => {
    const { router, audit } = makeRouter({ stopContainer: vi.fn(async () => ({ sessionFound: false })) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/sessions/ghost/stop-container',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({ ok: false, error: 'session_not_found' });
    expect(audit.at(-1)!).toMatchObject({ status: 'failed', action: 'runtime_board.session.stop_container' });
  });
});

describe('RuntimeBoardWriteRouter — group rebuild', () => {
  it('requiresConfirm two-step: nothing rebuilt or audited on the first call', async () => {
    const { router, audit, backends } = makeRouter();
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/rebuild',
      body: { opId: 'op-rebuild-1' },
      actorId: ACTOR,
    });
    expect(first?.status).toBe(200);
    expect(first?.body).toMatchObject({ requiresConfirm: true });
    expect((first?.body as { summary: string }).summary).toContain('interrupts any in-flight turn');
    expect((first?.body as { summary: string }).summary).toContain('saved config');
    expect(backends.rebuildGroupContainers).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);

    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/rebuild',
      body: { opId: 'op-rebuild-1', confirm: true },
      actorId: ACTOR,
    });
    expect(second).toMatchObject({ status: 200, body: { ok: true, stoppedCount: 2 } });
    expect(backends.rebuildGroupContainers).toHaveBeenCalledWith('g1', expect.any(String));
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      actorId: ACTOR,
      action: 'runtime_board.group.rebuild',
      status: 'succeeded',
      targetKind: 'agent_group',
      targetId: 'g1',
    });
    expect((audit.at(-1)!.summary ?? '').includes('stopped 2 running container')).toBe(true);
  });

  it('reports stoppedCount=0 when the group had no running container (still succeeds)', async () => {
    const { router, audit } = makeRouter({
      rebuildGroupContainers: vi.fn(async () => ({ groupFound: true, stoppedCount: 0 })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/rebuild',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result).toMatchObject({ status: 200, body: { ok: true, stoppedCount: 0 } });
    expect(audit.at(-1)!).toMatchObject({ action: 'runtime_board.group.rebuild', status: 'succeeded' });
    expect((audit.at(-1)!.summary ?? '').includes('no running container')).toBe(true);
  });

  it('404s (audited failed) when the agent group is unknown', async () => {
    const { router, audit } = makeRouter({ rebuildGroupContainers: vi.fn(async () => ({ groupFound: false })) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/ghost/rebuild',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({ ok: false, error: 'group_not_found' });
    expect(audit.at(-1)!).toMatchObject({ status: 'failed', action: 'runtime_board.group.rebuild' });
  });
});

describe('RuntimeBoardWriteRouter — group archive/unarchive', () => {
  it('archives without a confirm step and audits the reason in the summary', async () => {
    const { router, audit, receipts, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/archive',
      body: { archived: true, reason: 'no channel activity in 30 days' },
      actorId: ACTOR,
    });
    expect(result).toMatchObject({
      status: 200,
      body: {
        ok: true,
        archived: true,
        archivedAt: '2026-08-02T00:00:00.000Z',
        summaryMessage: { key: 'groups.archiveSucceeded', params: { group: 'g1' } },
      },
    });
    expect(backends.setGroupArchived).toHaveBeenCalledWith('g1', true, 'no channel activity in 30 days');
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      actorId: ACTOR,
      action: 'runtime_board.group.archive_set',
      status: 'succeeded',
      targetKind: 'agent_group',
      targetId: 'g1',
    });
    expect(audit.at(-1)!.summary).toContain('Archived group g1');
    expect(audit.at(-1)!.summary).toContain('no channel activity in 30 days');
    expect(receipts.at(-1)).toMatchObject({ action: 'runtime_board.group.archive_set', status: 'succeeded' });
  });

  it('unarchives (archived:false) and reports archivedAt:null', async () => {
    const { router, backends } = makeRouter({
      setGroupArchived: vi.fn(() => ({ groupFound: true, archivedAt: null })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/archive',
      body: { archived: false },
      actorId: ACTOR,
    });
    expect(result).toMatchObject({
      status: 200,
      body: {
        ok: true,
        archived: false,
        archivedAt: null,
        summaryMessage: { key: 'groups.unarchiveSucceeded', params: { group: 'g1' } },
      },
    });
    expect(backends.setGroupArchived).toHaveBeenCalledWith('g1', false, null);
  });

  it('400s (audited failed) when `archived` is not a boolean', async () => {
    const { router, audit, backends } = makeRouter();
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/archive',
      body: { archived: 'yes' },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(400);
    expect(result?.body).toMatchObject({ ok: false, error: expect.stringContaining('boolean') });
    expect(backends.setGroupArchived).not.toHaveBeenCalled();
    expect(audit.at(-1)!).toMatchObject({ status: 'failed', action: 'runtime_board.group.archive_set' });
  });

  it('404s (audited failed) when the agent group is unknown', async () => {
    const { router, audit } = makeRouter({ setGroupArchived: vi.fn(() => ({ groupFound: false, archivedAt: null })) });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/groups/ghost/archive',
      body: { archived: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({ ok: false, error: 'group_not_found' });
    expect(audit.at(-1)!).toMatchObject({ status: 'failed', action: 'runtime_board.group.archive_set' });
  });

  it('is idempotent under a repeated opId (no double-call)', async () => {
    const { router, backends } = makeRouter();
    const req = {
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/archive',
      body: { archived: true, opId: 'op-archive-1' },
      actorId: ACTOR,
    };
    const first = await router.handle(req);
    const second = await router.handle(req);
    expect(second).toEqual(first);
    expect(backends.setGroupArchived).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeBoardWriteRouter — widget soft delete', () => {
  it('requiresConfirm two-step: nothing deleted or audited on the first call', async () => {
    const { router, audit, receipts, backends } = makeRouter();
    const first = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/widgets/widget_abc123/delete',
      body: { opId: 'op-wd-1' },
      actorId: ACTOR,
    });
    expect(first?.status).toBe(200);
    expect(first?.body).toMatchObject({
      requiresConfirm: true,
      summaryMessage: { key: 'tools.deleteScope', params: { id: 'widget_abc123' } },
    });
    expect((first?.body as { summary: string }).summary).toContain('不可恢复');
    expect(backends.deleteWidget).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);

    const second = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/widgets/widget_abc123/delete',
      body: { opId: 'op-wd-1', confirm: true },
      actorId: ACTOR,
    });
    expect(second).toEqual({ status: 200, body: { ok: true, alreadyDeleted: false } });
    expect(backends.deleteWidget).toHaveBeenCalledWith('widget_abc123');
    expect(audit).toHaveLength(2);
    expect(audit.at(-1)!).toMatchObject({
      actorKind: 'user',
      actorId: ACTOR,
      action: 'runtime_board.widgets.delete',
      status: 'succeeded',
      targetKind: 'widget',
      targetId: 'widget_abc123',
      sessionId: null,
    });
    expect((audit.at(-1)!.summary ?? '').includes('CPU chart')).toBe(true);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ action: 'runtime_board.widgets.delete', status: 'succeeded' });
  });

  it('idempotent: re-deleting a tombstone succeeds with alreadyDeleted=true', async () => {
    const { router } = makeRouter({
      deleteWidget: vi.fn(() => ({ widgetFound: true, alreadyDeleted: true, title: 'T' })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/widgets/widget_gone/delete',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result).toEqual({ status: 200, body: { ok: true, alreadyDeleted: true } });
  });

  it('404s (audited failed) for an unknown widget id', async () => {
    const { router, audit } = makeRouter({
      deleteWidget: vi.fn(() => ({ widgetFound: false })),
    });
    const result = await router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/widgets/widget_nope/delete',
      body: { confirm: true },
      actorId: ACTOR,
    });
    expect(result?.status).toBe(404);
    expect(result?.body).toMatchObject({
      ok: false,
      error: 'widget_not_found',
      errorCode: 'tools_widget_not_found',
      errorMessage: { key: 'productError.toolsWidgetNotFound', params: {} },
    });
    expect(audit.at(-1)!).toMatchObject({ status: 'failed', action: 'runtime_board.widgets.delete' });
  });

  it('does not shadow the read-plane widgets list path (no /delete suffix → null)', async () => {
    const { router } = makeRouter();
    const result = await router.handle({
      method: 'GET',
      pathname: '/api/runtime-board/widgets',
      body: {},
      actorId: ACTOR,
    });
    expect(result).toBeNull();
  });
});

describe('structured product failures', () => {
  it('keeps the timeout envelope, terminal audit, one failed receipt and idempotent replay', async () => {
    const error = new ProductError('task_cancel_confirm_timeout', {});
    const { router, audit, receipts, backends } = makeRouter({
      cancelCurrentTask: vi.fn(async () => {
        throw error;
      }),
    });
    const request = {
      method: 'POST',
      pathname: '/api/runtime-board/sessions/session-test/tasks/task-test/cancel-current',
      actorId: ACTOR,
      body: { confirm: true, opId: 'timeout-op' },
    };
    const result = await router.handle(request);
    expect(result).toEqual({
      status: 500,
      body: { ok: false, error: error.message, errorCode: error.failure.code, errorMessage: error.failure.message },
    });
    expect(audit).toHaveLength(2);
    expect(audit[1]).toMatchObject({
      status: 'failed',
      summary: error.message,
      metadata: { errorCode: error.failure.code, errorMessage: error.failure.message },
    });
    expect(audit[1].operationId).toBe(audit[0].operationId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      status: 'failed',
      targetId: 'task-test',
      sessionId: 'session-test',
      opId: 'timeout-op',
    });
    expect(await router.handle(request)).toEqual(result);
    expect(backends.cancelCurrentTask).toHaveBeenCalledTimes(1);
    expect(audit).toHaveLength(2);
    expect(receipts).toHaveLength(1);
  });

  it('maps internal English and Chinese exceptions to the same generic typed error', async () => {
    for (const text of ['Internal failure', '内部失败']) {
      const { router, audit } = makeRouter({
        cancelCurrentTask: vi.fn(async () => {
          throw new Error(text);
        }),
      });
      const result = await router.handle({
        method: 'POST',
        pathname: '/api/runtime-board/sessions/s/tasks/t/cancel-current',
        actorId: ACTOR,
        body: { confirm: true },
      });
      expect(result).toEqual({
        status: 500,
        body: {
          ok: false,
          error: text,
          errorCode: 'internal_error',
          errorMessage: { key: 'productError.internal', params: {} },
        },
      });
      expect(audit[1].metadata).toEqual({
        errorCode: 'internal_error',
        errorMessage: { key: 'productError.internal', params: {} },
      });
    }
  });
});

describe('group action failure chain', () => {
  it('does not attempt deletion or create an operation when loading or checking fails', async () => {
    const { router, backends, audit, receipts } = makeRouter({
      loadGroupForDelete: vi.fn(() => {
        throw new Error('private DB diagnostic');
      }),
    });
    for (const confirm of [false, true]) {
      const result = await router.handle({
        method: 'POST',
        pathname: '/api/runtime-board/groups/g1/delete',
        body: { opId: 'check', confirm },
        actorId: ACTOR,
      });
      expect(result).toMatchObject({
        status: 500,
        body: {
          errorCode: 'group_delete_check_failed',
          errorMessage: { key: 'productError.groupDeleteCheckFailed', params: { group: 'g1' } },
        },
      });
      expect(JSON.stringify(result)).not.toContain('private DB');
    }
    expect(backends.deleteAgentGroupCascade).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
    expect(receipts).toHaveLength(0);
  });

  it('rechecks liveness after the confirmation snapshot without deleting, caching or auditing', async () => {
    const load = vi
      .fn()
      .mockReturnValueOnce(deleteInfo())
      .mockReturnValueOnce(deleteInfo({ hasLiveContainer: true }));
    const { router, backends, audit, receipts } = makeRouter({ loadGroupForDelete: load });
    const req = {
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body: { opId: 'live-after-probe' },
      actorId: ACTOR,
    };
    expect((await router.handle(req))?.body).toMatchObject({ requiresConfirm: true });
    expect(await router.handle({ ...req, body: { ...req.body, confirm: true } })).toMatchObject({
      status: 409,
      body: {
        error: 'group_has_live_container',
        errorCode: 'group_has_live_container',
        errorMessage: { params: { group: 'g1' } },
      },
    });
    expect(backends.deleteAgentGroupCascade).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
    expect(receipts).toHaveLength(0);
  });

  it('replays failed cascade with the exact HTTP failure, snapshot metadata and a single terminal receipt', async () => {
    const info = deleteInfo();
    const { router, backends, audit, receipts } = makeRouter({
      loadGroupForDelete: vi.fn(() => info),
      deleteAgentGroupCascade: vi.fn(() => {
        throw new Error('SQLITE constraint');
      }),
    });
    const req = {
      method: 'POST',
      pathname: '/api/runtime-board/groups/g1/delete',
      body: { opId: 'failed-delete', confirm: true },
      actorId: ACTOR,
    };
    const first = await router.handle(req);
    expect(await router.handle(req)).toBe(first);
    expect(backends.deleteAgentGroupCascade).toHaveBeenCalledTimes(1);
    expect(audit.map((row) => row.status)).toEqual(['requested', 'failed']);
    const failure = first?.body as { errorCode: string; errorMessage: MessageRef };
    expect(audit[1].metadata).toMatchObject({
      group: info.group,
      dependencies: info.dependencies,
      errorCode: failure.errorCode,
      errorMessage: failure.errorMessage,
      deletionScopeMessage: { key: 'groups.deleteConfirmSummary', params: { members: 3 } },
    });
    expect(receipts).toEqual([
      expect.objectContaining({
        status: 'failed',
        opId: 'failed-delete',
        errorCode: failure.errorCode,
        errorMessage: failure.errorMessage,
      }),
    ]);
  });

  it.each([true, false])(
    'preserves the real archive action (%s) in HTTP, audit, receipt and failed replay',
    async (archived) => {
      const { router, backends, audit, receipts } = makeRouter({
        setGroupArchived: vi.fn(() => {
          throw new Error('internal database detail');
        }),
      });
      const req = {
        method: 'POST',
        pathname: '/api/runtime-board/groups/g1/archive',
        body: { opId: 'failed-archive', archived },
        actorId: ACTOR,
      };
      const first = await router.handle(req);
      const code = archived ? 'group_archive_failed' : 'group_unarchive_failed';
      expect(first).toMatchObject({
        status: 500,
        body: { errorCode: code, errorMessage: { params: { group: 'g1' } } },
      });
      expect(JSON.stringify(first)).not.toContain('internal database detail');
      expect(await router.handle(req)).toBe(first);
      expect(backends.setGroupArchived).toHaveBeenCalledTimes(1);
      expect(audit.map((row) => row.status)).toEqual(['requested', 'failed']);
      expect(audit[1].metadata).toMatchObject({ errorCode: code });
      expect(receipts).toEqual([
        expect.objectContaining({ status: 'failed', opId: 'failed-archive', errorCode: code }),
      ]);
    },
  );

  it.each([null, 'true', 1, {}, [], undefined])(
    'keeps invalid archived=%j as a specific audited 400',
    async (archived) => {
      const { router, backends, audit, receipts } = makeRouter();
      const result = await router.handle({
        method: 'POST',
        pathname: '/api/runtime-board/groups/g1/archive',
        body: { archived },
        actorId: ACTOR,
      });
      expect(result).toMatchObject({
        status: 400,
        body: { error: '`archived` must be a boolean', errorCode: 'group_archive_invalid' },
      });
      expect(backends.setGroupArchived).not.toHaveBeenCalled();
      expect(audit[1].metadata).toMatchObject({ errorCode: 'group_archive_invalid' });
      expect(receipts[0]).toMatchObject({ status: 'failed', errorCode: 'group_archive_invalid' });
    },
  );
});

describe('group action audit outages preserve execution boundaries', () => {
  it.each(['delete', 'archive', 'unarchive'] as const)(
    'does not mutate %s when requested audit cannot be written',
    async (action) => {
      const backends = makeBackends({ loadGroupForDelete: vi.fn(() => deleteInfo()) });
      const receipt = vi.fn();
      const router = new RuntimeBoardWriteRouter({
        backends,
        recordAudit: () => {
          throw new Error('private audit store error');
        },
        publishReceipt: receipt,
      });
      const result = await router.handle({
        method: 'POST',
        pathname: `/api/runtime-board/groups/g1/${action === 'delete' ? 'delete' : 'archive'}`,
        body: { opId: 'audit-intent', confirm: true, archived: action !== 'unarchive' },
        actorId: ACTOR,
      });
      expect(result).toMatchObject({
        status: 500,
        body: {
          errorCode:
            action === 'delete'
              ? 'group_delete_check_failed'
              : action === 'archive'
                ? 'group_archive_failed'
                : 'group_unarchive_failed',
        },
      });
      expect(backends.deleteAgentGroupCascade).not.toHaveBeenCalled();
      expect(backends.setGroupArchived).not.toHaveBeenCalled();
      expect(receipt).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain('private audit');
    },
  );

  it.each(['delete', 'archive', 'unarchive'] as const)(
    'does not claim rollback or the opposite action when %s terminal audit fails',
    async (action) => {
      const backends = makeBackends({ loadGroupForDelete: vi.fn(() => deleteInfo()) });
      const audit: RecordAuditEventInput[] = [];
      const receipt = vi.fn();
      const router = new RuntimeBoardWriteRouter({
        backends,
        recordAudit: (row) => {
          if (row.status !== 'requested') throw new Error('private terminal audit error');
          audit.push(row);
        },
        publishReceipt: receipt,
      });
      const result = await router.handle({
        method: 'POST',
        pathname: `/api/runtime-board/groups/g1/${action === 'delete' ? 'delete' : 'archive'}`,
        body: { opId: 'audit-terminal', confirm: true, archived: action !== 'unarchive' },
        actorId: ACTOR,
      });
      expect(result).toMatchObject({
        status: 500,
        body: {
          errorCode:
            action === 'delete'
              ? 'group_delete_outcome_unknown'
              : action === 'archive'
                ? 'group_archive_outcome_unknown'
                : 'group_unarchive_outcome_unknown',
        },
      });
      expect(action === 'delete' ? backends.deleteAgentGroupCascade : backends.setGroupArchived).toHaveBeenCalledTimes(
        1,
      );
      expect(audit).toHaveLength(1);
      expect(receipt).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain('private terminal');
    },
  );
});

describe('RuntimeBoardWriteRouter — group-config editor contract', () => {
  const REV = { id: 'rev-13', number: 13, savedAt: '2026-09-14T14:31:00.000Z', savedBy: 'web:alice' };
  const view = (over: Partial<GroupConfigView['container']> = {}): GroupConfigView => ({
    ...groupView(over),
    revision: REV,
  });
  const post = (router: { handle: (req: never) => Promise<unknown> }, body: Record<string, unknown>) =>
    router.handle({
      method: 'POST',
      pathname: '/api/runtime-board/group-configs/g1',
      body,
      actorId: ACTOR,
    } as never) as Promise<{ status: number; body: Record<string, unknown> } | undefined>;

  it('returns the field path of a validation error', async () => {
    const { router } = makeRouter({ loadGroupConfig: vi.fn(() => view()) });
    const result = await post(router, { config: { model: 'gpt-5.6-sol' } });
    expect(result).toMatchObject({ status: 400, body: { ok: false, field: 'model' } });
  });

  it('lists structured changes on the confirm prompt', async () => {
    const { router } = makeRouter({ loadGroupConfig: vi.fn(() => view({ runtimeRoutes: CODEX_ROUTES })) });
    const result = await post(router, { config: { runtimeRoutes: CLAUDE_ROUTES } });
    expect(result?.body).toMatchObject({
      requiresConfirm: true,
      changes: [{ kind: 'route-channel', target: 'primary', before: 'codex-oauth', after: 'claude-oauth' }],
    });
  });

  it('409s before confirming when the form edited an older revision', async () => {
    const { router, backends, audit } = makeRouter({
      loadGroupConfig: vi.fn(() => view({ runtimeRoutes: CODEX_ROUTES })),
    });
    const result = await post(router, { config: { runtimeRoutes: CLAUDE_ROUTES }, expectedRevisionId: 'rev-12' });
    expect(result).toEqual({
      status: 409,
      body: { ok: false, error: 'revision_conflict', currentRevisionId: 'rev-13' },
    });
    expect(backends.saveGroupConfig).not.toHaveBeenCalled();
    expect(audit).toHaveLength(0);
  });

  it('409s when the revision moves during the save', async () => {
    const conflict = Object.assign(new Error('stale'), {
      name: 'GroupConfigConflictError',
      reason: 'stale-revision',
    });
    const loads = [view(), { ...view(), revision: { ...REV, id: 'rev-14', number: 14 } }];
    const { router } = makeRouter({
      loadGroupConfig: vi.fn(() => loads.shift() ?? null),
      saveGroupConfig: vi.fn(() => {
        throw conflict;
      }),
    });
    const result = await post(router, { config: { effort: 'high' }, expectedRevisionId: 'rev-13' });
    expect(result).toEqual({
      status: 409,
      body: { ok: false, error: 'revision_conflict', currentRevisionId: 'rev-14' },
    });
  });

  it('passes the expected revision to the backend and returns the new one', async () => {
    const { router, backends } = makeRouter({
      loadGroupConfig: vi.fn(() => view()),
      saveGroupConfig: vi.fn(() => ({ revisionId: 'rev-14', revisionNumber: 14 })),
    });
    const result = await post(router, { config: { effort: 'high' }, expectedRevisionId: 'rev-13' });
    expect(result).toEqual({
      status: 200,
      body: { ok: true, effective: 'next-spawn', revisionId: 'rev-14', revisionNumber: 14 },
    });
    expect(backends.saveGroupConfig).toHaveBeenCalledWith('g1', expect.anything(), expect.anything(), 'rev-13');
  });

  it('keeps stored MCP credentials sent back redacted and refuses new literals', async () => {
    const stored = { nmem: { command: 'nmem', env: { NMEM_TOKEN: 'secret-token' } } };
    const { router, backends } = makeRouter({ loadGroupConfig: vi.fn(() => view({ mcpServers: stored })) });
    const kept = await post(router, {
      config: { mcpServers: { nmem: { command: 'nmem', env: { NMEM_TOKEN: '<redacted>' } } } },
      expectedRevisionId: 'rev-13',
    });
    expect(kept?.status).toBe(200);
    expect(backends.saveGroupConfig).toHaveBeenCalledWith(
      'g1',
      expect.objectContaining({ json: { mcp_servers: stored } }),
      expect.anything(),
      'rev-13',
    );
    const literal = await post(router, {
      config: { mcpServers: { nmem: { command: 'nmem', env: { NMEM_TOKEN: 'typed-in' } } } },
    });
    expect(literal).toMatchObject({ status: 400, body: { field: 'mcpServers.nmem.env.NMEM_TOKEN' } });
  });
});
