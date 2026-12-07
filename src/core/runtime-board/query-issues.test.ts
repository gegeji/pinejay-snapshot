import { createHash } from 'node:crypto';
import { INSPECTION_GROUP } from '../../extensions/problem-inspection/inspection-source.js';
import { problemCopyResources } from '../../shared/i18n/problem-copy.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { renderMessage } from '../../shared/i18n/render.js';
import { translationResources } from '../../shared/i18n/resources.js';

import { closeDb, getDb } from '../../shared/db/connection.js';
import { pruneRuntimeEvents, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { clearIssueAck, setIssueAck } from '../../shared/db/issue-acks.js';
import { registerTestRoutes } from './test-routes.js';
import type { EventView } from './types-v2.js';
import { SUCCESS_ONLY_OWNERS, getRecoveryEntry, installRegisteredEventKinds } from './recovery-registry.js';
import {
  applyRetentionTruth,
  issueKey,
  issueSignature,
  INSPECTOR_GROUP_ID,
  projectIssues,
  queryRecoveredMcpIssues,
  queryRuntimeBoardIssue,
  queryRuntimeBoardIssueForLink,
  queryRuntimeBoardIssues,
} from './query-issues.js';
import { builtInHostRegistrations } from '../extension-runtime/built-in-registrations.js';
import { HostServiceSupervisor, type RegisteredHostService } from '../extension-runtime/host-services.js';
import { HostResourceRunner } from '../../shared/host-runtime/runner.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

installRegisteredEventKinds(builtInHostRegistrations.eventKinds);

function event(id: string, overrides: Partial<EventView> = {}): EventView {
  return {
    id,
    kind: 'agent.review-fork-failed',
    severity: 'critical',
    occurredAt: '2026-07-21T08:00:00.000Z',
    agentGroupId: 'auditor-a',
    sessionId: 'sess-a',
    taskId: null,
    causationId: null,
    summary: 'Review fork auth failed',
    detail: { provider: 'claude', classification: 'auth', errorMessage: '401 token expired' },
    ...overrides,
  };
}

describe('runtime issue projection', () => {
  it.each([['agent.mcp-tool-error', 'agent.mcp-tool-succeeded', { tool: 'test_tool' }]] as const)(
    'does not revive an expired scope when another %s scope recovers',
    (failureKind, recoveryKind, detail) => {
      const old = event('old-scope', {
        kind: failureKind,
        severity: 'warn',
        agentGroupId: 'old-test-group',
        occurredAt: '2026-10-02T00:00:00Z',
        detail,
      });
      const current = event('current-scope', {
        ...old,
        id: 'current-scope',
        agentGroupId: 'current-test-group',
        occurredAt: '2026-10-14T00:00:00Z',
      });
      const matched = event('matched', {
        ...current,
        id: 'matched',
        kind: recoveryKind,
        severity: 'info',
        occurredAt: '2026-10-18T14:43:15Z',
      });
      const options = { nowMs: Date.parse('2026-10-18T14:45:00Z') };
      const issue = (events: EventView[]) =>
        projectIssues(events, options).find((candidate) => candidate.issueKey === issueKey(old))!;
      expect(issue([old]).state).toBe('expired');
      expect(issue([current, matched]).state).toBe('resolved');
      expect(issue([old, current, matched])).toMatchObject({
        state: 'expired',
        stateReason: 'expired_no_recurrence',
        occurrenceCount: 2,
        activeAgentGroupIds: [],
      });
      expect(issue([old, current, matched]).affectedAgentGroupIds.sort()).toEqual([
        'current-test-group',
        'old-test-group',
      ]);
      expect(issue([{ ...old, agentGroupId: null }, current, matched])).toMatchObject({
        state: 'expired',
        activeAgentGroupIds: [],
      });

      const fresh = {
        ...current,
        id: 'unrecovered',
        agentGroupId: 'unrecovered-test-group',
        occurredAt: '2026-10-18T14:44:00Z',
      };
      expect(issue([old, current, matched, fresh])).toMatchObject({
        state: 'firing',
        activeAgentGroupIds: ['unrecovered-test-group'],
      });
      expect(issue([old, current, matched, { ...fresh, agentGroupId: null }])).toMatchObject({
        state: 'firing',
        activeAgentGroupIds: [],
      });
    },
  );

  it.each(['weather.source-recovered', 'backup.recovered', 'email.fetch-recovered'] as const)(
    'shows warning-level %s recovery receipts as resolved',
    (kind) => {
      const receipt = event('weather-recovery', {
        kind,
        severity: 'warn',
        detail: { source: 'test-primary' },
      });
      expect(projectIssues([receipt])[0]).toMatchObject({
        state: 'resolved',
        stateReason: 'recovered_signal',
        occurrenceCount: 1,
      });
      expect(applyRetentionTruth(projectIssues([receipt]), false)[0].state).toBe('resolved');
    },
  );
  it.each(['weather.source-degraded', 'backup.stale', 'email.fetch-stale'] as const)(
    'keeps an unrecovered %s failure firing',
    (kind) => {
      expect(
        projectIssues([event('unresolved', { kind, severity: 'warn' })], {
          nowMs: Date.parse('2026-07-21T08:05:00Z'),
        })[0].state,
      ).toBe('firing');
    },
  );

  it('resolves an old empty run and error streak only after a successful nonempty run of that series', () => {
    const failure = event('empty', {
      kind: 'task.outcome',
      severity: 'warn',
      taskId: 'old-task',
      detail: { seriesId: 'test-series', empty: true },
    });
    const streak = event('streak', { kind: 'aggregator.error-streak', detail: { seriesId: 'test-series' } });
    const success = event('success', {
      kind: 'task.outcome',
      severity: 'info',
      taskId: 'new-task',
      occurredAt: '2026-07-21T08:05:00Z',
      detail: {
        seriesId: 'test-series',
        empty: false,
        outcomeStatus: 'completed',
        artifacts: [{ type: 'file_changed', target: 'report.txt' }],
      },
    });
    const state = (candidate: EventView) =>
      projectIssues([failure, streak, candidate], { nowMs: Date.parse('2026-07-21T08:10:00Z') });
    expect(state(success).find((x) => x.issueKey === issueKey(failure))?.state).toBe('resolved');
    expect(state(success).find((x) => x.issueKey === issueKey(streak))?.state).toBe('resolved');
    for (const detail of [
      { ...success.detail, seriesId: 'another-series' },
      { ...success.detail, outcomeStatus: 'failed' },
      { ...success.detail, empty: true },
      { seriesId: 'test-series', empty: false },
    ]) {
      expect(state({ ...success, detail }).find((x) => x.issueKey === issueKey(failure))?.state).toBe('firing');
    }
    expect(
      state({ ...success, agentGroupId: 'other-group' }).find((x) => x.issueKey === issueKey(failure))?.state,
    ).toBe('firing');
  });

  it('keeps a model call error firing when its own turn records a failed outcome', () => {
    const failure = event('sdk-error', {
      kind: 'agent.sdk-error',
      severity: 'error',
      taskId: 'failed-task',
      detail: { classification: 'unknown', provider: 'claude' },
    });
    const outcome = (id: string, overrides: Partial<EventView>) =>
      event(id, {
        kind: 'task.outcome',
        taskId: 'failed-task',
        occurredAt: '2026-07-21T08:00:00.010Z',
        ...overrides,
      });
    const sameTurn = outcome('same-turn', {
      severity: 'warn',
      detail: { seriesId: 'test-series', empty: true, artifacts: [], outcomeStatus: 'failed' },
    });
    const state = (...later: EventView[]) =>
      projectIssues([failure, ...later], { nowMs: Date.parse('2026-07-21T08:10:00Z') }).find(
        (x) => x.issueKey === issueKey(failure),
      )?.state;
    expect(state(sameTurn)).toBe('firing');
    for (const outcomeStatus of ['cancelled', 'unknown', undefined]) {
      expect(state({ ...sameTurn, detail: { ...sameTurn.detail, outcomeStatus } })).toBe('firing');
    }
    const nextTurn = outcome('next-turn', {
      severity: 'warn',
      taskId: 'next-task',
      occurredAt: '2026-07-21T08:05:00Z',
      detail: { seriesId: 'test-series', empty: true, artifacts: [], outcomeStatus: 'completed' },
    });
    expect(state(sameTurn, nextTurn)).toBe('resolved');
    expect(state(sameTurn, { ...nextTurn, sessionId: 'another-session' })).toBe('firing');
  });

  it('leaves problem inspection runs to the inspection record', () => {
    const run = (agentGroupId: string) =>
      event(`empty-${agentGroupId}`, {
        kind: 'task.outcome',
        severity: 'warn',
        agentGroupId,
        taskId: `inspection:${agentGroupId}`,
        detail: { seriesId: `inspection:${agentGroupId}`, empty: true },
      });
    expect(INSPECTOR_GROUP_ID).toBe(INSPECTION_GROUP);
    const issues = projectIssues([run(INSPECTION_GROUP), run('ordinary-group')]);
    expect(issues.map((issue) => issue.affectedAgentGroupIds)).toEqual([['ordinary-group']]);
  });

  it('does not call a governance read-only run recovery without an accepted formal report', () => {
    const failure = event('audit-empty', {
      kind: 'task.outcome',
      severity: 'warn',
      detail: { seriesId: 'talk-daily-memory-governance', empty: true },
    });
    const read = event('audit-read', {
      kind: 'task.outcome',
      severity: 'info',
      taskId: 'audit-new',
      occurredAt: '2026-07-21T08:05:00Z',
      detail: {
        seriesId: 'talk-daily-memory-governance',
        empty: false,
        outcomeStatus: 'completed',
        artifacts: [{ type: 'mcp_tool_call', target: 'read_memory' }],
      },
    });
    expect(
      projectIssues([failure, read], { nowMs: Date.parse('2026-07-21T08:10:00Z') }).find(
        (x) => x.issueKey === issueKey(failure),
      )?.state,
    ).toBe('firing');
    const accepted = new Set([JSON.stringify([read.taskId, read.sessionId, read.detail.seriesId, read.agentGroupId])]);
    expect(
      projectIssues([failure, read], {
        nowMs: Date.parse('2026-07-21T08:10:00Z'),
        acceptedAuditOutcomes: accepted,
      }).find((x) => x.issueKey === issueKey(failure))?.state,
    ).toBe('resolved');
    expect(
      projectIssues([failure, { ...read, sessionId: 'another-session' }], {
        nowMs: Date.parse('2026-07-21T08:10:00Z'),
        acceptedAuditOutcomes: accepted,
      }).find((x) => x.issueKey === issueKey(failure))?.state,
    ).toBe('firing');
  });

  it('keeps legacy terminal failures unresolved while allowing nonempty work after a tool correction', () => {
    const failure = event('old-empty', {
      kind: 'task.outcome',
      severity: 'warn',
      taskId: 'old-task',
      detail: { seriesId: 'test-series', empty: true },
    });
    const later = event('legacy-result', {
      kind: 'task.outcome',
      severity: 'info',
      taskId: 'later-task',
      occurredAt: '2026-07-21T08:05:00Z',
      detail: { seriesId: 'test-series', empty: false, artifacts: [{ type: 'file_changed', target: 'report.txt' }] },
    });
    const error = event('retry', {
      kind: 'agent.mcp-tool-error',
      severity: 'error',
      taskId: 'later-task',
      detail: { tool: 'test_tool' },
    });
    const state = (err: EventView) =>
      projectIssues([failure, later, err], { nowMs: Date.parse('2026-07-21T08:10:00Z') }).find(
        (x) => x.issueKey === issueKey(failure),
      )?.state;
    expect(state(error)).toBe('resolved');
    expect(state({ ...error, kind: 'agent.sdk-error' })).toBe('firing');
    expect(state({ ...error, kind: 'agent.sdk-error', severity: 'warn' })).toBe('firing');
  });

  it('clears a tool error only after a later success of that tool in the same group', () => {
    const failure = event('tool-failed', {
      kind: 'agent.mcp-tool-error',
      severity: 'warn',
      detail: { tool: 'test_tool' },
    });
    const matched = event('tool-ok', {
      kind: 'agent.mcp-tool-succeeded',
      severity: 'info',
      occurredAt: '2026-07-21T08:05:00Z',
      detail: { tool: 'test_tool' },
    });
    const state = (receipt: EventView) =>
      projectIssues([failure, receipt], { nowMs: Date.parse('2026-07-21T08:10:00Z') }).find(
        (x) => x.issueKey === issueKey(failure),
      )?.state;
    expect(state(matched)).toBe('resolved');
    expect(state({ ...matched, agentGroupId: 'other-group' })).toBe('firing');
    expect(state({ ...matched, occurredAt: '2026-07-21T07:55:00Z' })).toBe('firing');
  });
  it.each([
    ['payload must be a JSON object', 'Agent 提交被拒绝'],
    ['relation legacy:1:2 requires source fragment evidence', 'Agent 提交被拒绝'],
    ['evidence excerpt is not present in fragment 211', 'Agent 提交被拒绝'],
    ['connect ECONNREFUSED 192.0.2.16:3001', '工具服务不可用'],
  ])('classifies tool failure from the actual cause: %s', async (exceptionMessage, title) => {
    const [issue] = projectIssues([
      event('mcp', { kind: 'agent.mcp-tool-error', detail: { tool: 'chronicle_write', exceptionMessage } }),
    ]);
    expect(issue.title).toBe(title);
    if (title === '工具服务不可用') expect(issue.nextStep).not.toContain('修正参数');
    const engine = i18next.createInstance();
    await engine.init({ resources: translationResources, lng: 'zh-CN', interpolation: { escapeValue: false } });
    expect(renderMessage(engine, issue.titleMessage!)).toBe(title);
    await engine.changeLanguage('en');
    expect(renderMessage(engine, issue.titleMessage!)).not.toMatch(/[\u4e00-\u9fff]/);
  });
  it('localizes missing delivery channels while preserving explicit platform names and raw evidence', async () => {
    const engine = i18next.createInstance();
    await engine.init({ resources: translationResources, lng: 'zh-CN', interpolation: { escapeValue: false } });
    for (const channelType of [undefined, '', 'custom-channel', 'telegram', 'wechat', 'whatsapp']) {
      const input = event('delivery-locale', {
        kind: 'delivery.retry-scheduled',
        detail: { messageId: 'msg-legacy', channelType, errorMessage: '原始错误 {{token}}', attempts: 1 },
      });
      const [issue] = projectIssues([input]);
      const ref = issue.evidence.executionMessage!;
      await engine.changeLanguage('zh-CN');
      expect(renderMessage(engine, ref)).toBe(issue.evidence.execution);
      await engine.changeLanguage('en');
      expect(renderMessage(engine, ref)).not.toMatch(/[\u4e00-\u9fff]/);
      if (channelType === 'custom-channel') expect(renderMessage(engine, ref)).toContain(channelType);
      expect(issue.evidence.raw).toContain('原始错误 {{token}}');
    }
  });
  it('keeps legacy copy and branch-local translations aligned across producer variants', async () => {
    const chinese = i18next.createInstance();
    const english = i18next.createInstance();
    await Promise.all([
      chinese.init({ resources: translationResources, lng: 'zh-CN', interpolation: { escapeValue: false } }),
      english.init({
        resources: translationResources,
        lng: 'en',
        fallbackLng: 'zh-CN',
        interpolation: { escapeValue: false },
      }),
    ]);
    const cases: Array<[string, EventView['detail']]> = [
      ['task.outcome', { empty: true, seriesId: 'sample-series' }],
      ['task.outcome', { empty: true }],
      ...['task', 'chat', 'other'].map(
        (value) => ['agent.no-message-blocks', { turnClassification: value }] as [string, EventView['detail']],
      ),
      ...['inbound-seq-read', 'outbound'].flatMap((stage) =>
        [true, false].map(
          (recovered) => ['agent.outbound-write-degraded', { stage, recovered }] as [string, EventView['detail']],
        ),
      ),
      ...[0, 1, 2].flatMap((queuedInboundCount) =>
        [10_000, 65_000].map(
          (oldestWaitMs) =>
            [
              'session.chat-blocked-by-task',
              { queuedInboundCount, oldestWaitMs, blockingTaskActive: queuedInboundCount !== 1 },
            ] as [string, EventView['detail']],
        ),
      ),
      ['agent.unknown-destination', { toName: 'original-target' }],
      ['agent.unknown-destination', {}],
      ['observability.accept-probe-failed', { portName: 'runtime-board' }],
      ['observability.accept-probe-failed', {}],
      ...['absolute-ceiling', 'claim-stuck', 'idle-ceiling', 'manual', 'other'].map(
        (reason) => ['container.killed', { reason }] as [string, EventView['detail']],
      ),
      ['container.exited', { code: 137, oomSuspected: true }],
      ['container.exited', { code: 0 }],
      ['container.exited', { code: 1, reason: 'manual' }],
      ['container.exited', { code: 1 }],
      ['container.exited', {}],
      ...['quota', 'rate-limit', 'network', 'auth', 'context-overflow', 'client-error', 'unknown', 'other'].map(
        (classification) => ['agent.sdk-error', { classification }] as [string, EventView['detail']],
      ),
      ['delivery.retry-scheduled', {}],
      ['observability.snapshot-parse-error', { source: 'inbound' }],
      ['observability.snapshot-parse-error', {}],
      ['delivery.permanent-cancelled', { reason: 'attempts-exceeded' }],
      ['delivery.permanent-cancelled', {}],
      ...['no-binding', 'denied-by-owner', 'gate-filtered', 'not-engaged', 'other'].map(
        (reason) => ['routing.dropped', { reason }] as [string, EventView['detail']],
      ),
      ...['aggregator.silent-streak', 'aggregator.error-streak'].flatMap((kind) =>
        [0, 1, 3].map((streakN) => [kind, { streakN, seriesId: 'sample-series' }] as [string, EventView['detail']]),
      ),
      ['aggregator.silent-streak', {}],
      ['aggregator.error-streak', {}],
      ...['auth', 'network'].flatMap((classification) =>
        ['claude', 'unknown'].map(
          (provider) => ['agent.review-fork-failed', { classification, provider }] as [string, EventView['detail']],
        ),
      ),
      ['agent.mcp-tool-error', { tool: 'original_tool', errorCode: 'CHRONICLE_INVALID_INPUT' }],
      ['agent.mcp-tool-error', { tool: 'original_tool', exceptionMessage: 'syntax error' }],
      ['agent.mcp-tool-error', {}],
      ['agent.mcp-tool-not-selected', { tool: 'schedule_task' }],
      ['group-config.tool-mention-gap', { missingTools: ['schedule_task', 'list_tasks'], fragments: [] }],
      ['schedule.task-failed-after-max-retries', {}],
      ['delivery.other', {}],
    ];
    for (const [kind, detail] of cases) {
      const input = event('localized', { kind, detail, summary: '原始诊断 {{unexpanded}}' });
      const issue = projectIssues([input])[0];
      expect(issue, kind).toBeDefined();
      expect(issue.titleMessage, `${kind} title`).toBeDefined();
      expect(issue.issueKey).toBe(issueKey(input));
      for (const field of ['title', 'diagnosis', 'impact', 'recommendation'] as const) {
        const ref = issue[`${field}Message`];
        if (!ref) {
          expect(issue[field] === null || (field === 'diagnosis' && kind === 'delivery.other')).toBe(true);
          continue;
        }
        expect(renderMessage(chinese, ref), `${kind} ${field}`).toBe(issue[field]);
        expect(renderMessage(english, ref), `${kind} ${field}`).not.toMatch(/[\u4e00-\u9fff]/);
      }
    }
    const unknown = projectIssues([
      event('unknown-copy', { kind: 'future.unknown', detail: {}, summary: '原文 {{untouched}}' }),
    ])[0];
    expect(unknown.title).toBe('原文 {{untouched}}');
    expect(unknown.diagnosis).toBe('原文 {{untouched}}');
    expect(unknown.titleMessage).toBeUndefined();
  });

  it('joins the generic model-service label to review copy without a stray space', () => {
    const auth = projectIssues([
      event('generic-auth', { detail: { provider: 'unknown', classification: 'auth', errorMessage: '401' } }),
    ])[0];
    expect(auth.diagnosis).toBe('模型服务凭据已过期或不可用');
    expect(auth.recommendation).toBe('重新登录模型服务');
    const other = projectIssues([
      event('generic-other', { detail: { classification: 'network', errorMessage: 'socket hang up' } }),
    ])[0];
    expect(other.diagnosis).toBe('模型服务的复盘执行失败');
    const named = projectIssues([event('named-auth')])[0];
    expect(named.diagnosis).toBe('Claude 凭据已过期或不可用');
    expect(named.recommendation).toBe('重新登录 Claude');
  });

  it('resolves an accept-path failure only after a later successful probe of that listener', () => {
    const failure = event('accept-failed', {
      kind: 'observability.accept-probe-failed',
      agentGroupId: null,
      sessionId: null,
      detail: { portName: 'runtime-board', port: 3010, consecutiveFailures: 3 },
    });
    const success = event('accept-ok', {
      kind: 'observability.accept-probe-succeeded',
      severity: 'info',
      agentGroupId: null,
      sessionId: null,
      occurredAt: '2026-07-21T08:01:00.000Z',
      detail: { portName: 'runtime-board', port: 3010, elapsedMs: 2 },
    });
    const state = (recovery: EventView) =>
      projectIssues([failure, recovery], { nowMs: Date.parse('2026-07-21T08:02:00.000Z') }).find(
        (i) => i.latestEventId === failure.id,
      )?.state;
    expect(state(success)).toBe('resolved');
    expect(state({ ...success, detail: { ...success.detail, port: 3011 } })).toBe('firing');
    expect(state({ ...success, occurredAt: '2026-07-21T07:59:00.000Z' })).toBe('firing');
  });

  it('ignores retired review-verification evidence while ordinary review-fork failures stay problems', () => {
    const nowMs = Date.parse('2026-07-21T09:00:00.000Z');
    const retired = [
      event('probe-verified', {
        kind: 'agent.review-probe-verified',
        severity: 'warn',
        detail: { outcome: 'fail', ruleTarget: 'CLAUDE.local.md' },
      }),
      event('verification-rolled-back', {
        detail: {
          provider: 'codex',
          errorMessage: 'restricted verification failed; all applied changes were rolled back',
        },
      }),
      event('invalid-probe', {
        detail: { provider: 'codex', errorMessage: 'invalid verification probe: expect.value is empty' },
      }),
    ];
    expect(projectIssues(retired, { nowMs })).toEqual([]);

    const providerFailure = event('provider-failure', {
      detail: { provider: 'codex', classification: 'runtime', errorMessage: 'provider returned HTTP 500' },
    });
    const issues = projectIssues([...retired, providerFailure], { nowMs });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ latestEventId: 'provider-failure', title: '复盘执行失败' });
  });

  it.each(['zh-CN', 'en', 'zh-HK', 'ja'] as const)(
    'titles and explains both missing-tool warnings from %s resources, naming the group and tools',
    async (locale) => {
      const engine = i18next.createInstance();
      await engine.init({ resources: translationResources, lng: locale, interpolation: { escapeValue: false } });
      const cases: Array<[EventView, string]> = [
        [
          event('gap', {
            kind: 'group-config.tool-mention-gap',
            severity: 'warn',
            agentGroupId: 'test-group',
            summary: 'fallback',
            detail: { missingTools: ['schedule_task', 'list_tasks'], fragments: ['module-scheduling.md'] },
          }),
          'schedule_task, list_tasks',
        ],
        [
          event('refused', {
            kind: 'agent.mcp-tool-not-selected',
            severity: 'warn',
            agentGroupId: 'test-group',
            summary: 'fallback',
            detail: { tool: 'schedule_task' },
          }),
          'schedule_task',
        ],
      ];
      for (const [input, tools] of cases) {
        const [issue] = projectIssues([input]);
        for (const field of ['title', 'diagnosis', 'impact', 'recommendation'] as const) {
          const ref = issue[`${field}Message`];
          expect(ref, `${input.kind} ${field}`).toBeDefined();
          expect(engine.exists(ref!.key, { lng: locale, fallbackLng: false }), ref!.key).toBe(true);
          const text = renderMessage(engine, ref!);
          expect(text, `${input.kind} ${field}`).not.toBe(ref!.key);
          if (locale === 'zh-CN') expect(text).toBe(issue[field]);
          if (locale === 'en') expect(text).not.toMatch(/[一-鿿]/);
        }
        expect(renderMessage(engine, issue.titleMessage!)).toContain(tools);
        expect(renderMessage(engine, issue.diagnosisMessage!)).toContain('test-group');
      }
    },
  );

  it('names a tool guard start failure as its own problem and clears it when the guard next starts', () => {
    const failure = event('guard-failure', {
      kind: 'agent.tool-guard-start-failed',
      severity: 'error',
      detail: { provider: 'codex', attempts: ['hooks/list failed: boom', 'hooks/list failed: boom'] },
    });
    const started = event('guard-started', {
      kind: 'agent.tool-guard-started',
      severity: 'info',
      occurredAt: '2026-07-21T08:01:00.000Z',
      detail: { provider: 'codex' },
    });
    const project = (events: EventView[]) =>
      projectIssues(events, { nowMs: Date.parse('2026-07-21T08:02:00.000Z') }).find(
        (issue) => issue.latestEventId === 'guard-failure',
      );
    const firing = project([failure]);
    expect(firing).toMatchObject({ state: 'firing', title: '工具保护启动失败' });
    expect(firing?.evidence.raw).toContain('hooks/list failed: boom');
    expect(firing?.nextStep).not.toContain('凭据');
    expect(project([failure, started])?.state).toBe('resolved');
    expect(project([failure, { ...started, sessionId: 'other-session' }])?.state).toBe('firing');
  });

  it('uses actual same-session inbound readability to recover only that database stage', () => {
    const failure = event('read-failure', {
      kind: 'agent.outbound-write-degraded',
      severity: 'error',
      detail: { stage: 'inbound-seq-read', rawError: 'readonly', recovered: true },
    });
    const verified = event('read-verified', {
      kind: 'agent.inbound-read-verified',
      severity: 'info',
      occurredAt: '2026-07-21T08:01:00.000Z',
      detail: { stage: 'inbound-seq-read', inboundMaxSeq: 10, seq: 11 },
    });
    const state = (events: EventView[]) =>
      projectIssues(events, { nowMs: Date.parse('2026-07-21T08:02:00.000Z') }).find(
        (issue) => issue.latestEventId === 'read-failure',
      )?.state;
    expect(state([failure, verified])).toBe('resolved');
    expect(state([failure, { ...verified, sessionId: 'other-session' }])).toBe('firing');
    expect(state([{ ...failure, detail: { ...failure.detail, stage: 'outbound-reopen' } }, verified])).toBe('firing');
  });

  it('merges refused calls per group and tool, and clears them when that group next uses the tool', () => {
    const refused = (id: string, tool: string, agentGroupId = 'test-group', minute = 0) =>
      event(id, {
        kind: 'agent.mcp-tool-not-selected',
        severity: 'warn',
        occurredAt: `2026-07-21T08:0${minute}:00.000Z`,
        agentGroupId,
        summary: `调用了名单里没有的工具：${tool}`,
        detail: { tool },
      });
    const project = (events: EventView[]) =>
      projectIssues(events, { nowMs: Date.parse('2026-07-21T08:09:00.000Z') }).filter(
        (issue) => issue.occurrences[0]?.kind === 'agent.mcp-tool-not-selected',
      );

    const issues = project([
      refused('r1', 'schedule_task'),
      refused('r2', 'schedule_task', 'test-group', 1),
      refused('r3', 'list_tasks', 'test-group', 2),
      refused('r4', 'schedule_task', 'other-test-group', 3),
    ]);
    expect(issues).toHaveLength(3);
    const merged = issues.find((issue) => issue.latestEventId === 'r2');
    expect(merged?.occurrences.map((occurrence) => occurrence.id).sort()).toEqual(['r1', 'r2']);
    expect(merged?.title).toContain('schedule_task');
    expect(merged?.lastSeenAt).toBe('2026-07-21T08:01:00.000Z');
    expect(merged?.affectedAgentGroupIds).toEqual(['test-group']);

    const used = event('used', {
      kind: 'agent.mcp-tool-succeeded',
      severity: 'info',
      occurredAt: '2026-07-21T08:05:00.000Z',
      agentGroupId: 'test-group',
      detail: { tool: 'schedule_task', durationMs: 1 },
    });
    const after = project([refused('r1', 'schedule_task'), refused('r4', 'schedule_task', 'other-test-group'), used]);
    expect(after.find((issue) => issue.latestEventId === 'r1')?.state).toBe('resolved');
    expect(after.find((issue) => issue.latestEventId === 'r4')?.state).toBe('firing');
  });

  it('counts a blocked-chat episode once while using its newest observation and clear evidence', () => {
    const detail = {
      blockingTaskId: 'task-a',
      oldestInboundId: 'chat-a',
      oldestWaitMs: 120000,
      queuedInboundCount: 1,
      episodeStartedAt: '2026-07-21T08:00:00.000Z',
    };
    const initial = event('block-start', {
      kind: 'session.chat-blocked-by-task',
      severity: 'warn',
      detail: { ...detail, phase: 'initial', blockingLevel: 'warn' },
    });
    const observation = event('block-observed', {
      kind: 'session.chat-blocked-by-task',
      severity: 'info',
      occurredAt: '2026-07-21T08:10:00.000Z',
      detail: {
        ...detail,
        phase: 'observation',
        oldestWaitMs: 720000,
        blockingLevel: 'error',
        blockingTaskActive: false,
      },
    });
    const active = projectIssues([initial, observation], { nowMs: Date.parse('2026-07-21T08:11:00.000Z') })[0];
    expect(active).toMatchObject({
      occurrenceCount: 1,
      latestEventId: 'block-observed',
      latestSeverity: 'error',
      state: 'firing',
    });
    expect(active.diagnosis).toContain('后台任务已结束');
    const cleared = event('block-clear', {
      kind: 'session.chat-block-cleared',
      severity: 'info',
      occurredAt: '2026-07-21T08:12:00.000Z',
      detail: { blockingTaskId: 'task-a', oldestInboundId: 'chat-a', reason: 'reply-delivered' },
    });
    const resolved = projectIssues([initial, observation, cleared], {
      nowMs: Date.parse('2026-07-21T08:13:00.000Z'),
    }).find((issue) => issue.latestEventId === 'block-observed');
    expect(resolved).toMatchObject({ occurrenceCount: 1, state: 'resolved', lastSeenAt: cleared.occurredAt });
  });

  it('groups repeated auth failures across agent groups and preserves occurrence evidence', () => {
    const issues = projectIssues(
      [
        event('evt-3', { occurredAt: '2026-07-21T08:03:00.000Z', agentGroupId: 'auditor-c' }),
        event('evt-2', { occurredAt: '2026-07-21T08:02:00.000Z', agentGroupId: 'auditor-b' }),
        event('evt-1'),
      ],
      { nowMs: Date.parse('2026-07-21T09:00:00.000Z') },
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      title: '复盘无法启动',
      occurrenceCount: 3,
      state: 'firing',
      stateReason: 'unresolved_failure',
      affectedAgentGroupIds: ['auditor-c', 'auditor-b', 'auditor-a'],
      occurrenceCountsByAgentGroup: [
        { agentGroupId: 'auditor-a', occurrenceCount: 1 },
        { agentGroupId: 'auditor-b', occurrenceCount: 1 },
        { agentGroupId: 'auditor-c', occurrenceCount: 1 },
      ],
    });
    expect(issues[0].stages.map((stage) => stage.label)).toEqual(['启动', 'Claude 鉴权失败', '未产生复盘结果']);
    expect(issues[0].stages[1]).toMatchObject({
      id: 'authenticate',
      state: 'failed',
      labelMessage: { key: 'eventDetail.stageAuthFailure', params: { provider: 'Claude' } },
      detailMessage: { key: 'eventDetail.stageAttempts', params: { n: 3 } },
    });
  });

  it('keeps review failure legacy facts aligned with the corrected typed Chinese source', async () => {
    const engine = i18next.createInstance();
    await engine.init({ lng: 'zh-CN', resources: translationResources, fallbackLng: false });
    const [issue] = projectIssues([
      event('review-timeout', { detail: { status: 'timeout', classification: 'timeout' } }),
    ]);
    expect(issue.stages[0].detail).toBe('已尝试发起复盘任务');
    expect(issue.stages[2].detail).toBe('未取得成功的复盘结果');
    for (const index of [0, 2]) {
      expect(renderMessage(engine, issue.stages[index].detailMessage!)).toBe(issue.stages[index].detail);
    }
  });

  it('does not label a non-auth review-fork failure as an auth stage', () => {
    const issues = projectIssues([event('evt-timeout', { detail: { provider: 'claude', classification: 'timeout' } })]);
    expect(issues).toHaveLength(1);
    expect(issues[0].diagnosis).toBe('Claude 复盘执行失败');
    expect(issues[0].stages.map((stage) => stage.label)).toEqual(['启动', 'Claude 执行失败', '未产生复盘结果']);
    expect(issues[0].stages[1].labelMessage).toEqual({
      key: 'eventDetail.stageExecutionFailure',
      params: { provider: 'Claude' },
    });
  });

  it('uses a localized generic provider stage without changing the legacy stage or classification', async () => {
    const engine = i18next.createInstance();
    await engine.init({ lng: 'en', resources: translationResources });
    const [issue] = projectIssues([
      event('unknown-provider', { detail: { provider: 'unknown', classification: 'timeout' } }),
    ]);
    expect(issue.stages[1]).toMatchObject({ id: 'authenticate', state: 'failed', label: '模型服务 执行失败' });
    expect(renderMessage(engine, issue.stages[1].labelMessage!)).toBe('Model service execution failed');
    expect(renderMessage(engine, issue.stages[1].detailMessage!)).toBe('1 attempt');
  });

  it('keeps non-auth review runtime failures scoped to the affected group', () => {
    const a = event('evt-a', { detail: { provider: 'claude', classification: 'timeout' } });
    const b = event('evt-b', {
      agentGroupId: 'auditor-b',
      detail: { provider: 'claude', classification: 'timeout' },
    });
    expect(issueKey(a)).not.toBe(issueKey(b));
  });

  it('adds only explicit review-fork facts when same-group issue signatures need a title distinction', () => {
    const explicitTimeout = event('evt-explicit-timeout', {
      detail: { provider: 'codex', classification: 'timeout', errorMessage: 'timed out while reading result' },
    });
    const inferredRuntime = event('evt-inferred-runtime', {
      occurredAt: '2026-07-21T08:01:00.000Z',
      detail: { provider: 'codex', errorMessage: 'provider returned malformed JSON' },
    });
    const explicitUnknown = event('evt-explicit-unknown', {
      occurredAt: '2026-07-21T08:02:00.000Z',
      detail: { provider: 'codex', classification: 'unknown', errorMessage: 'provider returned malformed JSON' },
    });
    const issues = projectIssues([explicitUnknown, inferredRuntime, explicitTimeout], {
      nowMs: Date.parse('2026-07-21T09:00:00.000Z'),
    });
    expect(issues.map((issue) => issue.title)).toEqual(['复盘执行失败', '复盘执行失败', '复盘执行失败（超时）']);
    const timeout = issues.find((issue) => issue.title === '复盘执行失败（超时）');
    expect(timeout?.titleMessage).toEqual({ key: 'problemCopy.reviewFork.disambiguated.timeout', params: {} });
    expect(issues[0]?.titleMessage).toEqual({ key: 'problemCopy.reviewFork.title.other', params: {} });
    expect(issueKey(inferredRuntime)).not.toBe(issueKey(explicitUnknown));
  });

  it('does not let changing free-form errors or summary split a stable auth problem', () => {
    const a = event('evt-a');
    const b = event('evt-b', {
      summary: 'Claude OAuth failed for another request id',
      detail: { provider: 'claude', errorMessage: 'OAuth token revoked yesterday' },
    });
    expect(issueSignature(a)).toBe(issueSignature(b));
  });

  it('splits extension handler failures by component and hook, not by error text', () => {
    const failure = (id: string, componentId: string, hook: string, errorMessage: string) =>
      event(id, {
        kind: 'extension.handler-failed',
        severity: 'error',
        summary: `${componentId} ${hook} failed`,
        detail: { componentId, hook, errorMessage },
      });
    const digest = failure('evt-1', 'email', 'delivery-action/emit_email_digest', 'smtp refused');
    const digestAgain = failure('evt-2', 'email', 'delivery-action/emit_email_digest', 'socket hang up');
    const callback = failure('evt-3', 'email', 'channel-callback/rr:', 'smtp refused');
    const learning = failure('evt-4', 'learning', 'delivery-policy/afterContentParsed', 'smtp refused');
    expect(issueSignature(digest)).toBe(issueSignature(digestAgain));
    expect(new Set([digest, callback, learning].map(issueKey)).size).toBe(3);
    expect(issueSignature(digest)).not.toContain('smtp');
    const issues = projectIssues([digest, digestAgain, callback, learning], {
      nowMs: Date.parse('2026-07-21T09:00:00.000Z'),
    });
    expect(issues).toHaveLength(3);
    expect(issueSignature(failure('evt-5', '', '', 'x'))).toBe(
      ['extension.handler-failed', 'unknown', 'unknown'].join('\u0000'),
    );
    expect(
      issueSignature(event('evt-6', { kind: 'extension.handler-failed', detail: { componentId: 'core:permissions' } })),
    ).toBe('routing.access-gate-failed');
  });

  it('marks all affected review scopes recovered only with explicit later completion evidence', () => {
    const failures = [
      event('evt-a', { agentGroupId: 'auditor-a', occurredAt: '2026-07-21T08:00:00.000Z' }),
      event('evt-b', { agentGroupId: 'auditor-b', occurredAt: '2026-07-21T08:01:00.000Z' }),
    ];
    const completeA = event('ok-a', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      agentGroupId: 'auditor-a',
      occurredAt: '2026-07-21T08:05:00.000Z',
      summary: 'Review completed',
      detail: { status: 'ok', provider: 'claude', verdict: 'no_change', reason: 'no reusable signal' },
    });
    expect(projectIssues([completeA, ...failures], { nowMs: Date.parse('2026-07-21T09:00:00.000Z') })[0].state).toBe(
      'firing',
    );

    const completeB = event('ok-b', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      agentGroupId: 'auditor-b',
      occurredAt: '2026-07-21T08:06:00.000Z',
      summary: 'Review completed',
      detail: { status: 'ok', provider: 'claude', verdict: 'changed', appliedCount: 1 },
    });
    expect(projectIssues([completeB, completeA, ...failures])[0]).toMatchObject({
      state: 'resolved',
      stateReason: 'recovered_signal',
    });
  });

  it('does not treat partial, empty, or unreceipted completion events as recovery', () => {
    const failure = event('evt-failed');
    const invalid = [
      event('partial', {
        kind: 'agent.review-fork-completed',
        severity: 'info',
        occurredAt: '2026-07-21T08:10:00.000Z',
        detail: { status: 'partial', verdict: 'changed', appliedCount: 1, provider: 'claude' },
      }),
      event('empty-change', {
        kind: 'agent.review-fork-completed',
        severity: 'info',
        occurredAt: '2026-07-21T08:11:00.000Z',
        detail: { status: 'ok', verdict: 'changed', appliedCount: 0, provider: 'claude' },
      }),
      event('unreceipted', {
        kind: 'agent.review-fork-completed',
        severity: 'info',
        occurredAt: '2026-07-21T08:12:00.000Z',
        detail: { status: 'ok', verdict: 'pending_approval', stagedCount: 1, provider: 'claude' },
      }),
    ];
    expect(projectIssues([...invalid, failure], { nowMs: Date.parse('2026-07-21T09:00:00.000Z') })[0].state).toBe(
      'firing',
    );

    const receipted = event('receipted', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      occurredAt: '2026-07-21T08:13:00.000Z',
      detail: {
        status: 'ok',
        verdict: 'pending_approval',
        stagedCount: 1,
        approvalReceiptIds: ['rwstg-1'],
        provider: 'claude',
      },
    });
    expect(
      projectIssues([receipted, ...invalid, failure], { nowMs: Date.parse('2026-07-21T09:00:00.000Z') })[0].state,
    ).toBe('resolved');
  });

  it('treats a retrospective run that settled with suggestions as recovery', () => {
    const failure = event('evt-failed');
    const suggested = event('suggested', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      occurredAt: '2026-07-21T08:14:00.000Z',
      detail: { status: 'ok', verdict: 'suggest', createdCount: 2, reason: '用户纠正了称呼', provider: 'claude' },
    });
    expect(projectIssues([suggested, failure], { nowMs: Date.parse('2026-07-21T09:00:00.000Z') })[0]).toMatchObject({
      state: 'resolved',
      stateReason: 'recovered_signal',
    });
  });

  it('closes a delivery retry only when the same message is later delivered', () => {
    const retry = event('retry', {
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      detail: { messageId: 'msg-1', channelType: 'telegram', errorClass: 'network', throwSite: 'send' },
    });
    const delivered = event('delivered', {
      kind: 'delivery.delivered',
      severity: 'info',
      occurredAt: '2026-07-21T08:15:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram' },
    });
    const other = event('other', {
      kind: 'delivery.delivered',
      severity: 'info',
      occurredAt: '2026-07-21T08:16:00.000Z',
      detail: { messageId: 'msg-2', channelType: 'telegram' },
    });
    const secondRetry = event('retry-2', {
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      detail: { messageId: 'msg-2', channelType: 'telegram', errorClass: 'network', throwSite: 'send' },
    });
    expect(issueKey(retry)).toBe(issueKey(secondRetry));
    expect(issueKey(retry)).not.toBe(issueKey(other));
    expect(projectIssues([delivered, retry])[0].state).toBe('resolved');
    expect(projectIssues([other, secondRetry, delivered, retry])[0]).toMatchObject({
      occurrenceCount: 2,
      state: 'resolved',
    });
  });

  it('projects a delivery root cause from the persisted summary without changing its classification head', () => {
    const retry = event('retry-cause', {
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      detail: {
        messageId: 'msg-cause',
        channelType: 'telegram',
        throwSite: 'send',
        errorClass: 'TypeError',
        attempts: 4,
        errorMessage:
          'TypeError: fetch failed; caused by AggregateError: all addresses failed; + Error: getaddrinfo ENOTFOUND api.telegram.org [code=ENOTFOUND]',
      },
    });
    const [issue] = projectIssues([retry]);
    expect(issue.title).toBe('消息投递失败，正在重试');
    expect(issue.evidence).toEqual({
      raw: 'Error: getaddrinfo ENOTFOUND api.telegram.org [code=ENOTFOUND]',
      execution: '向Telegram用户 cause 投递消息',
      executionMessage: { key: 'problemCopy.evidence.execution.deliveryTelegram', params: { id: 'cause' } },
      executionTooltip: 'msg-cause',
      magnitude: 'attempts=4',
      causeChain: [
        'TypeError: fetch failed',
        'caused by AggregateError: all addresses failed',
        '+ Error: getaddrinfo ENOTFOUND api.telegram.org [code=ENOTFOUND]',
      ],
    });
    expect(retry.detail.errorMessage).toMatch(/^TypeError: fetch failed/);
  });

  it('projects execution as an action with a short identity, keeping the full id for a tooltip', () => {
    const review = event('review-execution', {
      detail: {
        provider: 'codex',
        pin: 'sess-1784182659908-apvkvo0z',
        errorMessage: 'provider returned HTTP 500',
      },
    });
    const snapshot = event('snapshot-execution', {
      kind: 'observability.snapshot-parse-error',
      severity: 'warn',
      summary: 'Reply-target lookup failed to open session inbound.db',
      detail: { source: 'inbound', error: 'Cannot open database because the directory does not exist' },
    });
    const issues = projectIssues([review, snapshot]);
    expect(issues.find((issue) => issue.issueKey === issueKey(review))?.evidence).toMatchObject({
      execution: '复盘运行 apvkvo0z（codex）',
      executionMessage: {
        key: 'problemCopy.evidence.execution.reviewFork',
        params: { id: 'apvkvo0z', provider: 'codex' },
      },
      executionTooltip: 'sess-1784182659908-apvkvo0z',
      raw: 'provider returned HTTP 500',
    });
    expect(issues.find((issue) => issue.issueKey === issueKey(snapshot))?.evidence).toMatchObject({
      execution: '读取入站快照',
      executionMessage: { key: 'problemCopy.evidence.execution.snapshotInbound', params: {} },
      raw: 'Cannot open database because the directory does not exist',
    });
  });

  it('groups an unrecognized producer by kind and keeps it firing (expire-only, no registry entry) within its default TTL', () => {
    const first = event('evt-a', {
      kind: 'future.failure',
      occurredAt: '2026-07-21T08:00:00.000Z',
      summary: 'request 123 failed',
      detail: {},
    });
    const second = event('evt-b', {
      kind: 'future.failure',
      occurredAt: '2026-07-21T08:01:00.000Z',
      summary: 'request 999 exploded',
      detail: {},
    });
    const [issue] = projectIssues([first, second], { nowMs: Date.parse('2026-07-22T08:00:00.000Z') });
    expect(issue.occurrenceCount).toBe(2);
    expect(issue.state).toBe('firing');
    expect(issue.stateReason).toBe('unresolved_failure');
    expect(issue.nextStep).toBe('检查该事件的详细上下文以确定后续操作。');
    expect(issue.nextStepMessage).toEqual({ key: 'problemCopy.recovery.generic', params: {} });
  });

  it('classifies a deterministic curator GC run as routine, not a firing problem', () => {
    const gc = event('gc-1', {
      kind: 'maintenance.skill-gc',
      severity: 'info',
      summary: 'skill 保留检查：检查 2 个，回收 1 个',
      detail: { requestedCount: 2, appliedCount: 1 },
    });
    const issues = projectIssues([gc]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ state: 'routine', stateReason: 'routine_activity' });
  });

  it('never presents a recovered issue as definitive when the scan was truncated', () => {
    const failure = event('failed');
    const completed = event('completed', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      occurredAt: '2026-07-21T08:10:00.000Z',
      detail: { status: 'ok', verdict: 'changed', appliedCount: 1, provider: 'claude' },
    });
    const resolved = projectIssues([completed, failure]);
    expect(resolved[0].state).toBe('resolved');
    expect(applyRetentionTruth(resolved, false)[0]).toMatchObject({
      state: 'expired',
      stateReason: 'retention_limited',
    });
  });

  it('resolves a large all-recovered delivery outage in roughly linear time, not quadratic', () => {
    const COUNT = 20000;
    const events: EventView[] = [];
    for (let i = 0; i < COUNT; i++) {
      const messageId = `msg-${i}`;
      events.push(
        event(`retry-${i}`, {
          kind: 'delivery.retry-scheduled',
          severity: 'warn',
          occurredAt: `2026-07-21T08:00:${String(i % 60).padStart(2, '0')}.000Z`,
          detail: { messageId, channelType: 'telegram', errorClass: 'network', throwSite: 'send' },
        }),
      );
      events.push(
        event(`delivered-${i}`, {
          kind: 'delivery.delivered',
          severity: 'info',
          occurredAt: '2026-07-21T09:00:00.000Z',
          detail: { messageId, channelType: 'telegram' },
        }),
      );
    }

    const start = performance.now();
    const issues = projectIssues(events);
    const elapsedMs = performance.now() - start;

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ occurrenceCount: COUNT, state: 'resolved' });
    expect(elapsedMs).toBeLessThan(1000);
  });
});

describe('container.exited signature split (clean shutdown vs suspected OOM)', () => {
  it('does not merge a clean code=0 exit into the suspected-OOM issue', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const oomExit = event('ev-oom', {
      kind: 'container.exited',
      severity: 'error',
      occurredAt: '2026-08-03T10:00:00.000Z',
      agentGroupId: 'group-oom',
      detail: { code: -1, oomSuspected: true },
    });
    const cleanExit = event('ev-clean', {
      kind: 'container.exited',
      severity: 'info',
      occurredAt: '2026-08-03T11:00:00.000Z',
      agentGroupId: 'group-clean',
      detail: { code: 0, oomSuspected: false },
    });
    const issues = projectIssues([oomExit, cleanExit], { nowMs: now });
    expect(issues).toHaveLength(2);
    const oomIssue = issues.find((i) => i.activeAgentGroupIds.includes('group-oom'))!;
    expect(oomIssue.activeAgentGroupIds).toEqual(['group-oom']);
    expect(oomIssue.state).toBe('firing');
    const cleanIssue = issues.find((i) => i.activeAgentGroupIds.includes('group-clean'))!;
    expect(cleanIssue.state).toBe('routine');
  });
});

describe('seriesFamily normalization (one-shot task ids share one issue)', () => {
  it('merges per-run dynamic seriesIds into their stable family', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const runA = event('run-a', {
      kind: 'task.outcome',
      severity: 'warn',
      occurredAt: '2026-08-03T10:00:00.000Z',
      detail: { seriesId: 'relation-adjudicate-3948-3949-82674', empty: true },
    });
    const runB = event('run-b', {
      kind: 'task.outcome',
      severity: 'warn',
      occurredAt: '2026-08-03T11:00:00.000Z',
      detail: { seriesId: 'relation-adjudicate-3935-3937-82673', empty: true },
    });
    const cron = event('run-c', {
      kind: 'task.outcome',
      severity: 'warn',
      occurredAt: '2026-08-03T11:30:00.000Z',
      detail: { seriesId: 'chronicle-compiler-2h', empty: true },
    });
    const issues = projectIssues([runA, runB, cron], { nowMs: now });
    expect(issues).toHaveLength(2);
    const adjudicate = issues.find((i) => i.title.includes('relation-adjudicate'))!;
    expect(adjudicate.occurrenceCount).toBe(2);
    expect(adjudicate.title).toBe('任务空跑：relation-adjudicate');
    expect(issues.some((i) => i.title === '任务空跑：chronicle-compiler-2h')).toBe(true);
  });
});

describe('activeAgentGroupIds windowing (overview tile honesty)', () => {
  it('lists only groups whose own latest occurrence is inside the expiry window', () => {
    const now = Date.parse('2026-08-03T12:00:00.000Z');
    const recent = event('ev-recent', {
      kind: 'container.killed',
      severity: 'error',
      occurredAt: '2026-08-03T10:00:00.000Z',
      agentGroupId: 'group-hot',
      detail: { reason: 'absolute-ceiling' },
    });
    const stale = event('ev-stale', {
      kind: 'container.killed',
      severity: 'error',
      occurredAt: '2026-07-14T10:00:00.000Z',
      agentGroupId: 'group-cold',
      detail: { reason: 'absolute-ceiling' },
    });
    const issues = projectIssues([recent, stale], { nowMs: now });
    expect(issues).toHaveLength(1);
    expect([...issues[0].affectedAgentGroupIds].sort()).toEqual(['group-cold', 'group-hot']);
    expect(issues[0].activeAgentGroupIds).toEqual(['group-hot']);
  });
});

describe('problem lifecycle — firing / resolved / expired / silenced', () => {
  function killed(id: string, overrides: Partial<EventView> = {}): EventView {
    return event(id, {
      kind: 'container.killed',
      severity: 'error',
      detail: { reason: 'idle-ceiling', ageMs: 1000, incarnationId: 'inc-1' },
      ...overrides,
    });
  }

  it('resolves a generic (non-bespoke) kind via its registered recovery signal', () => {
    const failure = killed('k1', { sessionId: 'sess-x', occurredAt: '2026-07-21T08:00:00.000Z' });
    const spawned = event('spawn-1', {
      kind: 'container.spawned',
      severity: 'info',
      sessionId: 'sess-x',
      occurredAt: '2026-07-21T08:05:00.000Z',
      detail: { incarnationId: 'inc-2', image: 'a', argsHead: '', mountCount: 0 },
    });
    const issues = projectIssues([spawned, failure], { nowMs: Date.parse('2026-07-21T09:00:00.000Z') });
    expect(issues[0]).toMatchObject({ state: 'resolved', stateReason: 'recovered_signal' });
    expect(issues[0].nextStep).toContain('idle-ceiling');
  });

  it('does not resolve a generic kind when the later same-kind event is in a different session', () => {
    const failure = killed('k1', { sessionId: 'sess-x', occurredAt: '2026-07-21T08:00:00.000Z' });
    const spawnedElsewhere = event('spawn-1', {
      kind: 'container.spawned',
      severity: 'info',
      sessionId: 'sess-y',
      occurredAt: '2026-07-21T08:05:00.000Z',
      detail: { incarnationId: 'inc-2', image: 'a', argsHead: '', mountCount: 0 },
    });
    const issues = projectIssues([spawnedElsewhere, failure], { nowMs: Date.parse('2026-07-21T08:10:00.000Z') });
    expect(issues[0].state).toBe('firing');
  });

  it('expires an expire-only-by-default kind exactly at its TTL boundary, not before', () => {
    const failure = killed('k1', { sessionId: 'sess-x', occurredAt: '2026-07-21T00:00:00.000Z' });
    const justInside = Date.parse('2026-07-21T00:00:00.000Z') + 3 * 24 * 60 * 60 * 1000;
    const justOutside = justInside + 1;
    expect(projectIssues([failure], { nowMs: justInside })[0].state).toBe('firing');
    expect(projectIssues([failure], { nowMs: justOutside })[0].state).toBe('expired');
  });

  it('regresses a resolved issue back to firing on recurrence, preserving the cumulative occurrence count', () => {
    const firstFailure = killed('k1', { sessionId: 'sess-x', occurredAt: '2026-07-21T08:00:00.000Z' });
    const recoverySpawn = event('spawn-1', {
      kind: 'container.spawned',
      severity: 'info',
      sessionId: 'sess-x',
      occurredAt: '2026-07-21T08:05:00.000Z',
      detail: { incarnationId: 'inc-2', image: 'a', argsHead: '', mountCount: 0 },
    });
    const resolved = projectIssues([recoverySpawn, firstFailure], { nowMs: Date.parse('2026-07-21T08:10:00.000Z') });
    expect(resolved[0].state).toBe('resolved');

    const secondFailure = killed('k2', { sessionId: 'sess-x', occurredAt: '2026-07-21T09:00:00.000Z' });
    const regressed = projectIssues([recoverySpawn, firstFailure, secondFailure], {
      nowMs: Date.parse('2026-07-21T09:05:00.000Z'),
    });
    expect(regressed[0]).toMatchObject({ state: 'firing', occurrenceCount: 2 });
  });

  it('reports silenced while an active ack covers the issue, independent of the underlying state', () => {
    const failure = killed('k1', { sessionId: 'sess-x', occurredAt: '2026-07-21T08:00:00.000Z' });
    const key = issueKey(failure);
    const acks = new Map([[key, { until: '2026-07-25T00:00:00.000Z', reason: 'known flaky node' }]]);
    const issues = projectIssues([failure], { nowMs: Date.parse('2026-07-22T00:00:00.000Z'), acks });
    expect(issues[0]).toMatchObject({
      state: 'silenced',
      stateReason: 'ack_active',
      silencedUntil: '2026-07-25T00:00:00.000Z',
      silencedReason: 'known flaky node',
    });
  });

  it('re-evaluates to the underlying state once the ack expires ("ack 到期回评估")', () => {
    const failure = killed('k1', { sessionId: 'sess-x', occurredAt: '2026-07-21T08:00:00.000Z' });
    const key = issueKey(failure);
    const acks = new Map([[key, { until: '2026-07-22T00:00:00.000Z', reason: 'known flaky node' }]]);
    expect(projectIssues([failure], { nowMs: Date.parse('2026-07-21T23:00:00.000Z'), acks })[0].state).toBe('silenced');
    expect(projectIssues([failure], { nowMs: Date.parse('2026-07-22T01:00:00.000Z'), acks })[0].state).toBe('firing');
    const afterExpiry = projectIssues([failure], { nowMs: Date.parse('2026-07-22T01:00:00.000Z'), acks })[0];
    expect(afterExpiry.silencedUntil).toBe(null);
    expect(afterExpiry.silencedReason).toBe(null);
  });
});

describe('task.outcome / aggregator streak signature split (per seriesId)', () => {
  it('does not merge two unrelated cron series under one task.outcome issue', () => {
    const emptyRunA = event('outcome-a', {
      kind: 'task.outcome',
      severity: 'warn',
      detail: { seriesId: 'relation-adjudicate', artifacts: [], empty: true, durationMs: 10 },
    });
    const emptyRunB = event('outcome-b', {
      kind: 'task.outcome',
      severity: 'warn',
      detail: { seriesId: 'feed_intel.hourly_score', artifacts: [], empty: true, durationMs: 10 },
    });
    expect(issueKey(emptyRunA)).not.toBe(issueKey(emptyRunB));
    const issues = projectIssues([emptyRunA, emptyRunB]);
    expect(issues).toHaveLength(2);
  });

  it('still merges repeated occurrences of the SAME series into one issue', () => {
    const first = event('outcome-1', {
      kind: 'task.outcome',
      severity: 'warn',
      occurredAt: '2026-08-03T08:00:00.000Z',
      detail: { seriesId: 'relation-audit', artifacts: [], empty: true, durationMs: 10 },
    });
    const second = event('outcome-2', {
      kind: 'task.outcome',
      severity: 'warn',
      occurredAt: '2026-08-03T09:00:00.000Z',
      detail: { seriesId: 'relation-audit', artifacts: [], empty: true, durationMs: 10 },
    });
    expect(issueKey(first)).toBe(issueKey(second));
    expect(projectIssues([first, second])[0].occurrenceCount).toBe(2);
  });

  it('counts only the failing occurrences of a mixed-severity series', () => {
    const healthyRun = (id: string, occurredAt: string) =>
      event(id, {
        kind: 'task.outcome',
        severity: 'info',
        occurredAt,
        detail: { seriesId: 'feed_intel.hourly_score', artifacts: [{ type: 'mcp_tool_call' }], empty: false },
      });
    const emptyRun = (id: string, occurredAt: string) =>
      event(id, {
        kind: 'task.outcome',
        severity: 'warn',
        occurredAt,
        detail: { seriesId: 'feed_intel.hourly_score', artifacts: [], empty: true },
      });
    const issues = projectIssues(
      [
        healthyRun('ok-1', '2026-08-04T09:00:00.000Z'),
        emptyRun('empty-1', '2026-08-04T10:00:00.000Z'),
        healthyRun('ok-2', '2026-08-04T11:00:00.000Z'),
        healthyRun('ok-3', '2026-08-04T13:02:41.000Z'),
      ],
      { nowMs: Date.parse('2026-08-04T13:30:00.000Z') },
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      title: '任务空跑：feed_intel.hourly_score',
      occurrenceCount: 1,
      firstSeenAt: '2026-08-04T10:00:00.000Z',
      lastSeenAt: '2026-08-04T10:00:00.000Z',
      latestEventId: 'empty-1',
      latestSeverity: 'warn',
    });
    expect(issues[0].occurrences.map((o) => o.id)).toEqual(['empty-1']);
  });

  it('lets a mixed-severity issue expire on its own last failure, not on later healthy runs', () => {
    const base = { kind: 'task.outcome' as const, detail: { seriesId: 'feed_intel.hourly_score', empty: false } };
    const staleFailure = event('empty-old', {
      ...base,
      severity: 'warn',
      occurredAt: '2026-07-05T10:00:00.000Z',
      detail: { seriesId: 'feed_intel.hourly_score', artifacts: [], empty: true },
    });
    const freshHealthyRun = event('ok-now', { ...base, severity: 'info', occurredAt: '2026-08-04T13:00:00.000Z' });
    const issues = projectIssues([staleFailure, freshHealthyRun], { nowMs: Date.parse('2026-08-04T13:30:00.000Z') });
    expect(issues[0]).toMatchObject({ state: 'expired', stateReason: 'expired_no_recurrence' });
  });

  it('keeps an all-info series whole as routine activity', () => {
    const runs = ['2026-08-04T11:00:00.000Z', '2026-08-04T12:00:00.000Z'].map((occurredAt, i) =>
      event(`ok-${i}`, {
        kind: 'task.outcome',
        severity: 'info',
        occurredAt,
        detail: { seriesId: 'feed_intel.hourly_score', artifacts: [{ type: 'mcp_tool_call' }], empty: false },
      }),
    );
    const issues = projectIssues(runs, { nowMs: Date.parse('2026-08-04T13:00:00.000Z') });
    expect(issues[0]).toMatchObject({ state: 'routine', occurrenceCount: 2 });
  });

  it('splits aggregator.silent-streak and aggregator.error-streak issues by seriesId', () => {
    const silentA = event('silent-a', {
      kind: 'aggregator.silent-streak',
      severity: 'warn',
      detail: { seriesId: 'series-a', streakN: 3, taskIds: ['t1', 't2', 't3'] },
    });
    const silentB = event('silent-b', {
      kind: 'aggregator.silent-streak',
      severity: 'warn',
      detail: { seriesId: 'series-b', streakN: 3, taskIds: ['t4', 't5', 't6'] },
    });
    const errorA = event('error-a', {
      kind: 'aggregator.error-streak',
      severity: 'error',
      detail: { seriesId: 'series-a', streakN: 3, taskIds: ['t1', 't2', 't3'] },
    });
    expect(issueKey(silentA)).not.toBe(issueKey(silentB));
    expect(issueKey(silentA)).not.toBe(issueKey(errorA));
  });
});

describe('agent.mcp-tool-error signature split (per tool call op)', () => {
  function mcpError(id: string, overrides: Partial<EventView> = {}): EventView {
    return event(id, {
      kind: 'agent.mcp-tool-error',
      severity: 'warn',
      detail: {
        tool: 'chronicle_write',
        argsRedacted: { op: 'add-observation' },
        exceptionMessage: 'invalid input (CHRONICLE_INVALID_INPUT)',
        stackTop: '',
        durationMs: 5,
        failureMode: 'returned-error',
        errorCode: 'CHRONICLE_INVALID_INPUT',
      },
      ...overrides,
    });
  }

  it('does not weld two different chronicle ops sharing one errorCode into one issue', () => {
    const aspectFailure = mcpError('mcp-a', { detail: { argsRedacted: { op: 'add-observation' } } });
    const familyFailure = mcpError('mcp-b', { detail: { argsRedacted: { op: 'update-event' } } });
    const a = { ...aspectFailure, detail: { ...mcpError('x').detail, ...aspectFailure.detail } };
    const b = { ...familyFailure, detail: { ...mcpError('x').detail, ...familyFailure.detail } };
    expect(issueKey(a)).not.toBe(issueKey(b));
  });

  it('still merges repeated occurrences of the same tool/errorCode/op', () => {
    const a = mcpError('mcp-a');
    const b = mcpError('mcp-b');
    expect(issueKey(a)).toBe(issueKey(b));
  });

  it('falls back to a stable bucket for tools with no op argument (browser/widget tools)', () => {
    const noOpA = mcpError('mcp-a', {
      detail: { tool: 'inspect_widget_screenshot', argsRedacted: {}, errorCode: undefined, failureMode: 'threw' },
    });
    const noOpB = mcpError('mcp-b', {
      detail: { tool: 'inspect_widget_screenshot', argsRedacted: {}, errorCode: undefined, failureMode: 'threw' },
    });
    expect(issueKey(noOpA)).toBe(issueKey(noOpB));
  });

  it('keeps dispatch-count outcomes from proving recovery even when some calls may have succeeded', () => {
    const oldUnrecovered = mcpError('mcp-old', {
      agentGroupId: 'chronicle_auditor',
      taskId: 'relation-audit-old',
      occurredAt: '2026-08-18T08:00:00.000Z',
      detail: {
        ...mcpError('defaults').detail,
        argsRedacted: { op: 'add-observation' },
      },
    });
    const latestFailure = mcpError('mcp-latest', {
      agentGroupId: 'chronicle_auditor',
      taskId: 'relation-audit-latest',
      occurredAt: '2026-08-19T08:00:00.000Z',
    });
    const recoveredOutcome = event('outcome-latest', {
      kind: 'task.outcome',
      severity: 'info',
      agentGroupId: 'chronicle_auditor',
      taskId: 'relation-audit-latest',
      occurredAt: '2026-08-19T08:05:00.000Z',
      detail: {
        seriesId: 'relation-audit-latest',
        artifacts: [{ type: 'mcp_tool_call', target: 'mcp__nanoclaw__chronicle_write', detail: '2 calls' }],
        empty: false,
        durationMs: 300_000,
      },
    });

    const [issue] = projectIssues([recoveredOutcome, latestFailure, oldUnrecovered], {
      nowMs: Date.parse('2026-08-19T09:00:00.000Z'),
    });
    expect(issue).toMatchObject({ state: 'firing', stateReason: 'unresolved_failure' });
  });

  it('does not call a task recovered when every recorded call failed', () => {
    const failure = mcpError('mcp-only-failure', {
      taskId: 'relation-audit-failed',
      occurredAt: '2026-08-19T08:00:00.000Z',
    });
    const outcome = event('outcome-failed', {
      kind: 'task.outcome',
      severity: 'info',
      taskId: 'relation-audit-failed',
      occurredAt: '2026-08-19T08:01:00.000Z',
      detail: {
        seriesId: 'relation-audit-failed',
        artifacts: [{ type: 'mcp_tool_call', target: 'mcp__nanoclaw__chronicle_write', detail: '1 call' }],
        empty: false,
        durationMs: 60_000,
      },
    });
    expect(projectIssues([outcome, failure], { nowMs: Date.parse('2026-08-19T09:00:00.000Z') })[0].state).toBe(
      'firing',
    );
  });

  it('describes Chronicle schema mistakes as rejected input, not a service outage', () => {
    const schemaMistake = mcpError('mcp-schema', {
      taskId: 'query-task',
      detail: {
        ...mcpError('defaults').detail,
        tool: 'chronicle_query',
        argsRedacted: { op: 'query-sql' },
        errorCode: 'CHRONICLE_INTERNAL_ERROR',
        exceptionMessage: 'chronicle query failed: no such column: date (CHRONICLE_INTERNAL_ERROR)',
      },
    });
    const [issue] = projectIssues([schemaMistake], { nowMs: Date.parse('2026-08-19T09:00:00.000Z') });
    expect(issue).toMatchObject({
      diagnosis: '这一次请求的参数或查询不符合工具契约',
      impact: '本次调用未完成；同一智能体后续成功使用该工具时，问题会自动解除',
    });
    expect(issue.recommendation).toContain('schema');
  });

  it('lets a later task in the same agent group prove that the tool path recovered', () => {
    const chatFailure = mcpError('mcp-chat', {
      agentGroupId: 'chronicle_agent',
      taskId: null,
      occurredAt: '2026-08-19T08:00:00.000Z',
    });
    const laterOutcome = event('outcome-later-task', {
      kind: 'agent.mcp-tool-succeeded',
      severity: 'info',
      agentGroupId: 'chronicle_agent',
      taskId: 'task-b',
      occurredAt: '2026-08-19T08:05:00.000Z',
      detail: {
        tool: 'chronicle_write',
        durationMs: 1,
      },
    });

    const issues = projectIssues([laterOutcome, chatFailure], {
      nowMs: Date.parse('2026-08-19T09:00:00.000Z'),
    });
    const mcpIssue = issues.find((issue) =>
      issue.occurrences.some((occurrence) => occurrence.kind === 'agent.mcp-tool-error'),
    );
    expect(mcpIssue).toMatchObject({ state: 'resolved', stateReason: 'recovered_signal' });
  });

  it('does not use another agent group success as MCP recovery evidence', () => {
    const failure = mcpError('mcp-group-a', {
      agentGroupId: 'chronicle_agent',
      taskId: 'task-a',
      occurredAt: '2026-08-19T08:00:00.000Z',
    });
    const otherOutcome = event('outcome-other', {
      kind: 'agent.mcp-tool-succeeded',
      severity: 'info',
      agentGroupId: 'chronicle_compiler',
      taskId: 'task-b',
      occurredAt: '2026-08-19T08:05:00.000Z',
      detail: {
        tool: 'chronicle_write',
        durationMs: 1,
      },
    });
    const issues = projectIssues([otherOutcome, failure], {
      nowMs: Date.parse('2026-08-19T09:00:00.000Z'),
    });
    const mcpIssue = issues.find((issue) =>
      issue.occurrences.some((occurrence) => occurrence.kind === 'agent.mcp-tool-error'),
    );
    expect(mcpIssue?.state).toBe('firing');
  });
});

describe('agent.sdk-error signature split (host-level cause vs group-level cause)', () => {
  function sdkError(id: string, detail: Record<string, unknown>, agentGroupId = 'feed_intel'): EventView {
    return event(id, {
      kind: 'agent.sdk-error',
      severity: 'error',
      agentGroupId,
      summary: 'Agent SDK error',
      detail: { provider: 'claude', rawMessage: 'boom', ...detail },
    });
  }

  it('scopes a group-level classification per agent group', () => {
    const a = sdkError('sdk-a', { classification: 'unknown' }, 'feed_intel');
    const b = sdkError('sdk-b', { classification: 'unknown' }, 'chronicle_auditor');
    expect(issueKey(a)).not.toBe(issueKey(b));
  });

  it('aggregates a host-level classification across agent groups', () => {
    const a = sdkError('sdk-a', { classification: 'auth' }, 'feed_intel');
    const b = sdkError('sdk-b', { classification: 'auth' }, 'chronicle_auditor');
    expect(issueKey(a)).toBe(issueKey(b));
  });

  it('aggregates network across groups — the path to the provider is shared', () => {
    const a = sdkError('sdk-a', { classification: 'network' }, 'feed_intel');
    const b = sdkError('sdk-b', { classification: 'network' }, 'chronicle_auditor');
    expect(issueKey(a)).toBe(issueKey(b));
  });

  it('keeps two classifications apart within one group', () => {
    const network = sdkError('sdk-a', { classification: 'network' });
    const unknown = sdkError('sdk-b', { classification: 'unknown' });
    expect(issueKey(network)).not.toBe(issueKey(unknown));
  });

  it('keeps two providers apart for the same host-level classification', () => {
    const claude = sdkError('sdk-a', { provider: 'claude', classification: 'quota' });
    const codex = sdkError('sdk-b', { provider: 'codex', classification: 'quota' });
    expect(issueKey(claude)).not.toBe(issueKey(codex));
  });

  it('no longer collapses the whole kind into one identity', () => {
    const groupScoped = sdkError('sdk-a', { classification: 'unknown' }, 'feed_intel');
    const hostScoped = sdkError('sdk-b', { classification: 'auth' }, 'chronicle_auditor');
    expect(issueKey(groupScoped)).not.toBe(issueKey(hostScoped));
  });
});

describe('delivery signature no longer keyed on throwSite', () => {
  it('merges the same channel/errorClass failure across different throwSite labels', () => {
    const before = event('d-before', {
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      detail: {
        messageId: 'msg-1',
        channelType: 'telegram',
        errorClass: 'network',
        throwSite: 'src/core/delivery/delivery.ts:453',
      },
    });
    const after = event('d-after', {
      kind: 'delivery.retry-scheduled',
      severity: 'warn',
      detail: { messageId: 'msg-2', channelType: 'telegram', errorClass: 'network', throwSite: 'retry-loop' },
    });
    expect(issueKey(before)).toBe(issueKey(after));
  });
});

describe('delivery.permanent-cancelled closes an occurrence without claiming a fix', () => {
  it('maps a fully-cancelled-with-no-delivery group to expired, not resolved', () => {
    const failure = event('d-fail', {
      kind: 'delivery.dispatch-failed',
      severity: 'error',
      occurredAt: '2026-08-01T08:00:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram', errorClass: 'TypeError' },
    });
    const cancelled = event('d-cancel', {
      kind: 'delivery.permanent-cancelled',
      severity: 'error',
      occurredAt: '2026-08-02T08:00:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram', errorClass: 'TypeError', reason: 'attempts-exceeded' },
    });
    const issues = projectIssues([failure, cancelled], { nowMs: Date.parse('2026-08-03T00:00:00.000Z') });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ state: 'expired', stateReason: 'expired_no_recurrence', occurrenceCount: 2 });
  });

  it('keeps a mixed group firing while at least one message is still genuinely pending', () => {
    const settledFailure = event('d-fail-1', {
      kind: 'delivery.dispatch-failed',
      severity: 'error',
      occurredAt: '2026-08-01T08:00:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram', errorClass: 'TypeError' },
    });
    const settledCancel = event('d-cancel-1', {
      kind: 'delivery.permanent-cancelled',
      severity: 'error',
      occurredAt: '2026-08-01T09:00:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram', errorClass: 'TypeError', reason: 'attempts-exceeded' },
    });
    const pendingFailure = event('d-fail-2', {
      kind: 'delivery.dispatch-failed',
      severity: 'error',
      occurredAt: '2026-08-02T08:00:00.000Z',
      detail: { messageId: 'msg-2', channelType: 'telegram', errorClass: 'TypeError' },
    });
    const issues = projectIssues([settledFailure, settledCancel, pendingFailure], {
      nowMs: Date.parse('2026-08-02T09:00:00.000Z'),
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].state).toBe('firing');
  });

  it('still resolves when the failure was actually delivered, not merely cancelled', () => {
    const failure = event('d-fail', {
      kind: 'delivery.dispatch-failed',
      severity: 'error',
      occurredAt: '2026-08-01T08:00:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram', errorClass: 'TypeError' },
    });
    const delivered = event('d-delivered', {
      kind: 'delivery.delivered',
      severity: 'info',
      occurredAt: '2026-08-01T09:00:00.000Z',
      detail: { messageId: 'msg-1', channelType: 'telegram' },
    });
    const issues = projectIssues([failure, delivered], { nowMs: Date.parse('2026-08-03T00:00:00.000Z') });
    expect(issues[0]).toMatchObject({ state: 'resolved', stateReason: 'recovered_signal' });
  });
});

describe('latestSuccessfulOutcome scoped to review-fork failures only', () => {
  it('does not attach an unrelated review-fork completion to a non-review-fork issue', () => {
    const toolFailure = event('tool-fail', {
      kind: 'agent.mcp-tool-error',
      severity: 'warn',
      agentGroupId: 'widget-group',
      occurredAt: '2026-08-03T08:00:00.000Z',
      detail: {
        tool: 'inspect_widget_screenshot',
        argsRedacted: {},
        exceptionMessage: 'already published',
        stackTop: '',
        durationMs: 4,
        failureMode: 'threw',
      },
    });
    const unrelatedReview = event('unrelated-review', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      agentGroupId: 'widget-group',
      occurredAt: '2026-08-03T07:00:00.000Z',
      detail: { status: 'ok', provider: 'claude', verdict: 'changed', appliedCount: 2 },
    });
    const [issue] = projectIssues([toolFailure, unrelatedReview]);
    expect(issue.latestSuccessfulOutcome).toBeNull();
  });
});

describe('queryRuntimeBoardIssue — bounded deep-link scan', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  it('marks a degraded extension service recovered once a later Host start brings it up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const hostStart = async (rendererStarts: boolean) => {
        const services: RegisteredHostService[] = [
          {
            extensionId: 'test-widgets',
            service: {
              name: 'renderer',
              phase: 'listen',
              failure: 'degrade',
              start: () => {
                if (!rendererStarts) throw new Error('synthetic bind failure');
              },
            },
          },
          {
            extensionId: 'test-chronicle',
            service: { name: 'endpoint', phase: 'listen', failure: 'degrade', start: () => undefined },
          },
        ];
        const supervisor = new HostServiceSupervisor(services, {
          context: { rehearsal: false },
          recordEvent: (event) => recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        });
        const runner = new HostResourceRunner(() => undefined);
        await supervisor.startPhase('listen', runner);
        await runner.cleanup();
      };
      const startedAtMs = Date.parse('2026-11-01T08:00:00.000Z');
      vi.setSystemTime(startedAtMs);
      await hostStart(false);
      const [failure] = getDb()
        .prepare("SELECT id FROM runtime_events WHERE kind = 'extension.service-start-failed'")
        .all() as Array<{ id: string }>;
      const params = new URLSearchParams({ eventId: String(failure.id), states: 'firing,resolved,expired' });
      const state = (nowMs: number) => {
        const list = queryRuntimeBoardIssues(params, { nowMs });
        const key = list.resolvedIssueKey!;
        return [list.issues.find((issue) => issue.issueKey === key)?.state, queryRuntimeBoardIssue(key)?.state];
      };
      expect(state(startedAtMs + 60_000)).toEqual(['firing', 'firing']);

      vi.setSystemTime(startedAtMs + 10 * 60_000);
      await hostStart(true);
      expect(state(startedAtMs + 11 * 60_000)).toEqual(['resolved', 'resolved']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets the internal inspection scan reach problems beyond the public 500-item cap', () => {
    const nowMs = Date.now();
    for (let index = 0; index < 501; index += 1) {
      recordRuntimeEvent({
        severity: 'critical',
        summary: 'Synthetic isolated tool failure',
        occurredAt: new Date(nowMs - index * 1000).toISOString(),
        detail: {
          kind: 'agent.mcp-tool-error',
          tool: 'inspection_test_' + String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26)),
          argsRedacted: {},
          exceptionMessage: 'synthetic failure',
          stackTop: 'synthetic.ts:1',
          durationMs: 1,
        },
      });
    }
    const params = new URLSearchParams({ states: 'firing', limit: '1000' });
    expect(queryRuntimeBoardIssues(params, { nowMs }).issues).toHaveLength(500);
    expect(queryRuntimeBoardIssues(params, { nowMs, allIssues: true }).issues).toHaveLength(501);
  });

  it('skips events that a retired kind no longer files under itself when opening its old link', () => {
    const nowMs = Date.now();
    const failure = (componentId: string, secondsAgo: number) =>
      recordRuntimeEvent({
        severity: 'error',
        summary: `${componentId} failed`,
        occurredAt: new Date(nowMs - secondsAgo * 1000).toISOString(),
        detail: {
          kind: 'extension.handler-failed',
          componentId,
          hook: 'delivery-action/emit',
          failureClass: 'internal',
          error: 'boom',
          gated: false,
        },
      });
    failure('learning', 60);
    failure('core:permissions', 10);
    const mergedKey = `issue-v1-${createHash('sha256').update('extension.handler-failed').digest('hex').slice(0, 20)}`;

    const opened = queryRuntimeBoardIssueForLink(mergedKey);

    expect(opened?.issueKey).toBe(
      issueKey(
        event('probe', {
          kind: 'extension.handler-failed',
          severity: 'error',
          detail: { componentId: 'learning', hook: 'delivery-action/emit' },
        }),
      ),
    );
  });

  it('returns nothing for an old merged link when every remaining event belongs to another problem', () => {
    recordRuntimeEvent({
      severity: 'error',
      summary: 'permissions failed',
      occurredAt: new Date().toISOString(),
      detail: {
        kind: 'extension.handler-failed',
        componentId: 'core:permissions',
        hook: 'access-gate',
        failureClass: 'internal',
        error: 'boom',
        gated: false,
      },
    });
    const mergedKey = `issue-v1-${createHash('sha256').update('extension.handler-failed').digest('hex').slice(0, 20)}`;

    expect(queryRuntimeBoardIssueForLink(mergedKey)).toBeNull();
  });

  it('opens an old merged extension-failure link on the newest per-extension problem', () => {
    const nowMs = Date.now();
    const failure = (componentId: string, secondsAgo: number) =>
      recordRuntimeEvent({
        severity: 'error',
        summary: `${componentId} delivery failed`,
        occurredAt: new Date(nowMs - secondsAgo * 1000).toISOString(),
        detail: {
          kind: 'extension.handler-failed',
          componentId,
          hook: 'delivery-action/emit',
          failureClass: 'internal',
          error: 'boom',
          gated: false,
        },
      });
    failure('email', 60);
    failure('learning', 30);
    const mergedKey = `issue-v1-${createHash('sha256').update('extension.handler-failed').digest('hex').slice(0, 20)}`;

    expect(queryRuntimeBoardIssue(mergedKey)).toBeNull();
    const opened = queryRuntimeBoardIssueForLink(mergedKey);
    expect(opened?.issueKey).toBe(
      issueKey(
        event('probe', {
          kind: 'extension.handler-failed',
          severity: 'error',
          detail: { componentId: 'learning', hook: 'delivery-action/emit' },
        }),
      ),
    );
  });

  it('keeps mixed expired and recovered scopes historical in complete detail and a bounded list', async () => {
    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const mismatch = (agentGroupId: string, daysAgo: number) =>
      recordRuntimeEvent({
        severity: 'warn',
        summary: 'synthetic tool failure',
        agentGroupId,
        sessionId: `session-${agentGroupId}`,
        occurredAt: new Date(nowMs - daysAgo * dayMs).toISOString(),
        detail: {
          kind: 'agent.mcp-tool-error',
          tool: 'synthetic_tool',
          argsRedacted: {},
          exceptionMessage: 'synthetic failure',
          stackTop: '',
          durationMs: 1,
        },
      });
    const oldId = mismatch('old-test-group', 16);
    mismatch('current-test-group', 4);
    recordRuntimeEvent({
      severity: 'info',
      summary: 'synthetic tool success',
      agentGroupId: 'current-test-group',
      sessionId: 'session-current-test-group',
      occurredAt: new Date(nowMs - 60_000).toISOString(),
      detail: {
        kind: 'agent.mcp-tool-succeeded',
        tool: 'synthetic_tool',
        durationMs: 1,
      },
    });
    const params = new URLSearchParams({ eventId: oldId, states: 'firing,resolved,expired' });
    const fullList = queryRuntimeBoardIssues(params, { nowMs });
    const key = fullList.resolvedIssueKey!;
    expect(fullList.complete).toBe(true);
    expect(fullList.issues.find((issue) => issue.issueKey === key)).toMatchObject({
      state: 'expired',
      activeAgentGroupIds: [],
      occurrenceCount: 2,
    });
    expect(queryRuntimeBoardIssue(key)).toMatchObject({
      state: 'expired',
      activeAgentGroupIds: [],
      occurrenceCount: 2,
    });
    for (const [agentGroupId, state] of [
      ['old-test-group', 'expired'],
      ['current-test-group', 'resolved'],
    ]) {
      const scopedList = queryRuntimeBoardIssues(
        new URLSearchParams({ agentGroupId, states: 'firing,resolved,expired' }),
        { nowMs },
      );
      expect(scopedList.issues.find((issue) => issue.issueKey === key)).toMatchObject({
        state,
        activeAgentGroupIds: [],
      });
    }

    const insert = getDb().prepare(
      `INSERT INTO runtime_events (id,kind,severity,occurred_at,summary,detail_json,created_at) VALUES (?, 'maintenance.skill-gc', 'info', ?, 'synthetic filler', '{}', ?)`,
    );
    getDb().transaction(() => {
      const occurredAt = new Date(nowMs - 8 * dayMs).toISOString();
      for (let n = 0; n < 20_000; n++) insert.run(`scope-filler-${n}`, occurredAt, occurredAt);
    })();
    const boundedList = await settledList(params, { nowMs });
    expect(boundedList.complete).toBe(false);
    expect(boundedList.issues.find((issue) => issue.issueKey === key)).toMatchObject({
      state: 'expired',
      stateReason: 'retention_limited',
      activeAgentGroupIds: [],
    });
    const fullDetail = queryRuntimeBoardIssue(key)!;
    expect(fullDetail).toMatchObject({
      state: 'expired',
      stateReason: 'expired_no_recurrence',
      activeAgentGroupIds: [],
      occurrenceCount: 2,
    });
    expect(fullDetail.occurrences.map((occurrence) => occurrence.agentGroupId).sort()).toEqual([
      'current-test-group',
      'old-test-group',
    ]);

    mismatch('unrecovered-test-group', 0);
    const firingList = await settledList(params, { nowMs });
    expect(firingList.complete).toBe(false);
    for (const issue of [
      firingList.issues.find((candidate) => candidate.issueKey === key),
      queryRuntimeBoardIssue(key),
    ]) {
      expect(issue).toMatchObject({
        state: 'firing',
        activeAgentGroupIds: ['unrecovered-test-group'],
      });
    }
    expect(firingList.issues.find((issue) => issue.issueKey === key)?.occurrenceCount).toBe(2);
    expect(queryRuntimeBoardIssue(key)?.occurrenceCount).toBe(3);
  });

  it('requires an accepted report with the exact task, session and series in both list and detail', () => {
    const nowMs = Date.now();
    const seriesId = 'talk-daily-memory-governance';
    const common = { agentGroupId: 'test-auditor', sessionId: 'test-session' };
    const failedId = recordRuntimeEvent({
      ...common,
      taskId: 'test-old-task',
      severity: 'warn',
      summary: 'empty audit',
      occurredAt: new Date(nowMs - 60_000).toISOString(),
      detail: { kind: 'task.outcome', seriesId, empty: true, artifacts: [], durationMs: 10 },
    });
    recordRuntimeEvent({
      ...common,
      taskId: 'test-new-task',
      severity: 'info',
      summary: 'audit read tools',
      occurredAt: new Date(nowMs - 30_000).toISOString(),
      detail: {
        kind: 'task.outcome',
        seriesId,
        empty: false,
        outcomeStatus: 'completed',
        artifacts: [{ type: 'mcp_tool_call', target: 'read_memory', detail: '1 call' }],
        durationMs: 10,
      },
    });
    getDb().exec(`CREATE TEMP TABLE nmem_audit_reports (id,source_task_id,source_session_id,source_series_id);
      CREATE TEMP TABLE nmem_audit_submissions (accepted_report_id,source_task_id,source_session_id,source_series_id,status,source_agent_group_id);`);
    const params = new URLSearchParams({ eventId: failedId });
    const state = () => {
      const list = queryRuntimeBoardIssues(params, { nowMs });
      const id = list.resolvedIssueKey!;
      return [list.issues.find((issue) => issue.issueKey === id)?.state, queryRuntimeBoardIssue(id)?.state];
    };
    expect(state()).toEqual(['firing', 'firing']);
    getDb()
      .prepare('INSERT INTO nmem_audit_reports VALUES (?,?,?,?)')
      .run('test-report', 'test-new-task', 'test-session', seriesId);
    getDb()
      .prepare('INSERT INTO nmem_audit_submissions VALUES (?,?,?,?,?,?)')
      .run('test-report', 'test-new-task', 'wrong-session', seriesId, 'accepted', 'test-auditor');
    expect(state()).toEqual(['firing', 'firing']);
    getDb().exec("UPDATE nmem_audit_submissions SET source_session_id='test-session', status='rejected'");
    expect(state()).toEqual(['firing', 'firing']);
    getDb().exec("UPDATE nmem_audit_submissions SET status='accepted'");
    getDb().exec("UPDATE nmem_audit_submissions SET source_agent_group_id='other-group'");
    expect(state()).toEqual(['firing', 'firing']);
    getDb().exec("UPDATE nmem_audit_submissions SET source_agent_group_id='test-auditor'");
    expect(state()).toEqual(['resolved', 'resolved']);
  });

  it('does not scan past maxScanRows, and does not claim a truncated read is a confident "resolved"', () => {
    recordRuntimeEvent({
      severity: 'info',
      summary: 'review completed',
      agentGroupId: 'auditor-a',
      occurredAt: '2026-07-21T08:05:00.000Z',
      detail: {
        kind: 'agent.review-fork-completed',
        status: 'ok',
        verdict: 'changed',
        provider: 'claude',
        requestedCount: 1,
        appliedCount: 1,
        stagedCount: 0,
        approvalReceiptIds: [],
        rejectedCount: 0,
        targets: [],
      },
    });
    recordRuntimeEvent({
      severity: 'critical',
      summary: 'review fork auth failed',
      agentGroupId: 'auditor-a',
      occurredAt: '2026-07-21T08:04:00.000Z',
      detail: {
        kind: 'agent.review-fork-failed',
        pin: 'p1',
        errorMessage: '401 token expired',
        status: 'failed',
        provider: 'claude',
        classification: 'auth',
      },
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'unrelated',
      occurredAt: '2026-07-21T08:03:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'a', argsHead: '', mountCount: 0 },
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'unrelated, older still',
      occurredAt: '2026-07-21T08:02:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'i2', image: 'a', argsHead: '', mountCount: 0 },
    });

    const target = issueKey(
      event('failure', {
        agentGroupId: 'auditor-a',
        detail: { provider: 'claude', classification: 'auth' },
      }),
    );

    const issue = queryRuntimeBoardIssue(target, { pageSize: 3, maxScanRows: 3 });
    expect(issue).not.toBeNull();
    expect(issue).toMatchObject({ state: 'expired', stateReason: 'retention_limited' });
  });

  it('returns null instead of paging past maxScanRows for an issue that only exists beyond the bound', () => {
    recordRuntimeEvent({
      severity: 'info',
      summary: 'filler 1',
      occurredAt: '2026-07-21T08:05:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'f1', image: 'a', argsHead: '', mountCount: 0 },
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'filler 2',
      occurredAt: '2026-07-21T08:04:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'f2', image: 'a', argsHead: '', mountCount: 0 },
    });
    recordRuntimeEvent({
      severity: 'info',
      summary: 'filler 3',
      occurredAt: '2026-07-21T08:03:00.000Z',
      detail: { kind: 'container.spawned', incarnationId: 'f3', image: 'a', argsHead: '', mountCount: 0 },
    });
    recordRuntimeEvent({
      severity: 'critical',
      summary: 'review fork auth failed',
      agentGroupId: 'auditor-a',
      occurredAt: '2026-07-21T08:02:00.000Z',
      detail: {
        kind: 'agent.review-fork-failed',
        pin: 'p1',
        errorMessage: '401 token expired',
        status: 'failed',
        provider: 'claude',
        classification: 'auth',
      },
    });

    const target = issueKey(
      event('failure', {
        agentGroupId: 'auditor-a',
        detail: { provider: 'claude', classification: 'auth' },
      }),
    );

    expect(queryRuntimeBoardIssue(target, { pageSize: 3, maxScanRows: 3 })).toBeNull();
  });
});

describe('latest successful outcome scoping', () => {
  it('does not attach another agent group review success to a host-scoped failure', () => {
    const hostFailure = event('host-fail', {
      agentGroupId: null,
      occurredAt: '2026-07-21T09:00:00.000Z',
      detail: { classification: 'auth', errorMessage: '401 token expired' },
    });
    const groupSuccess = event('ok-group', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      agentGroupId: 'auditor-a',
      occurredAt: '2026-07-21T08:00:00.000Z',
      summary: 'Review completed',
      detail: { status: 'ok', provider: 'claude', verdict: 'changed', appliedCount: 3 },
    });

    const [issue] = projectIssues([hostFailure, groupSuccess], { nowMs: Date.parse('2026-07-21T10:00:00.000Z') });
    expect(issue.latestSuccessfulOutcome).toBeNull();
  });

  it('keeps the last known-good review for the failure own scope', () => {
    const failure = event('grp-fail', { agentGroupId: 'auditor-a', occurredAt: '2026-07-21T09:00:00.000Z' });
    const success = event('ok-a', {
      kind: 'agent.review-fork-completed',
      severity: 'info',
      agentGroupId: 'auditor-a',
      occurredAt: '2026-07-21T08:00:00.000Z',
      summary: 'Review completed',
      detail: { status: 'ok', provider: 'claude', verdict: 'changed', appliedCount: 3 },
    });

    const [issue] = projectIssues([failure, success], { nowMs: Date.parse('2026-07-21T10:00:00.000Z') });
    expect(issue.latestSuccessfulOutcome).toMatchObject({ eventId: 'ok-a', label: '已落地 3 项变更' });
    expect(issue.state).toBe('firing');
  });
});

describe('queryRuntimeBoardIssues — deep-link resolution', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  function failure(occurredAt: string, errorMessage = '401 token expired'): string {
    return recordRuntimeEvent({
      severity: 'critical',
      summary: 'Review fork auth failed',
      agentGroupId: 'auditor-a',
      sessionId: 'sess-a',
      occurredAt,
      detail: {
        kind: 'agent.review-fork-failed',
        pin: 'review-fork',
        status: 'failed',
        provider: 'claude',
        classification: 'auth',
        errorMessage,
      },
    });
  }

  it('names the owning issue for an occurrence older than the three the list carries', () => {
    const oldest = failure('2026-07-21T08:00:00.000Z');
    for (let i = 1; i <= 4; i++) failure(`2026-07-21T08:0${i}:00.000Z`);

    const response = queryRuntimeBoardIssues(new URLSearchParams({ eventId: oldest }), {
      nowMs: Date.parse('2026-07-21T09:00:00.000Z'),
    });

    expect(response.issues).toHaveLength(1);
    const owning = response.issues[0];
    expect(owning.occurrences).toHaveLength(3);
    expect(owning.occurrences.some((occurrence) => occurrence.id === oldest)).toBe(false);
    expect(response.resolvedIssueKey).toBe(owning.issueKey);
  });

  it('returns null for an absent event and when no eventId was asked for', () => {
    failure('2026-07-21T08:00:00.000Z');
    const nowMs = Date.parse('2026-07-21T09:00:00.000Z');

    expect(
      queryRuntimeBoardIssues(new URLSearchParams({ eventId: 'evt-does-not-exist' }), { nowMs }).resolvedIssueKey,
    ).toBeNull();
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).resolvedIssueKey).toBeNull();
  });

  it('resolves to the issue that actually owns the event when several exist', () => {
    const authEvent = failure('2026-07-21T08:00:00.000Z');
    const otherEvent = recordRuntimeEvent({
      severity: 'error',
      summary: 'mcp tool failed',
      agentGroupId: 'auditor-a',
      sessionId: 'sess-a',
      occurredAt: '2026-07-21T08:10:00.000Z',
      detail: {
        kind: 'agent.mcp-tool-error',
        tool: 'nmem_search',
        argsRedacted: {},
        exceptionMessage: 'timed out',
        stackTop: 'nmem_search',
        durationMs: 12,
        errorCode: 'ETIMEDOUT',
      },
    });

    const nowMs = Date.parse('2026-07-21T09:00:00.000Z');
    const forAuth = queryRuntimeBoardIssues(new URLSearchParams({ eventId: authEvent }), { nowMs });
    const forOther = queryRuntimeBoardIssues(new URLSearchParams({ eventId: otherEvent }), { nowMs });

    expect(forAuth.resolvedIssueKey).not.toBeNull();
    expect(forOther.resolvedIssueKey).not.toBeNull();
    expect(forAuth.resolvedIssueKey).not.toBe(forOther.resolvedIssueKey);
    const owning = forAuth.issues.find((issue) => issue.issueKey === forAuth.resolvedIssueKey);
    expect(owning?.occurrences.some((occurrence) => occurrence.id === authEvent)).toBe(true);
  });
});

describe('issue owner resolution', () => {
  const NOW = Date.parse('2026-07-22T08:00:00.000Z');
  const AT = '2026-07-22T07:00:00.000Z';

  it('carries the owner of a failing kind from the recovery registry', () => {
    const [issue] = projectIssues([event('e-owner-1', { kind: 'agent.mcp-tool-error', occurredAt: AT })], {
      nowMs: NOW,
    });
    expect(issue.owner).toBe(getRecoveryEntry('agent.mcp-tool-error')!.owner);
  });

  it('leaves routine groups without an owner, because they are not failures', () => {
    const [issue] = projectIssues(
      [event('e-owner-2', { kind: 'container.spawned', severity: 'info', occurredAt: AT })],
      { nowMs: NOW },
    );
    expect(issue.state).toBe('routine');
    expect(issue.owner).toBeNull();
  });

  it('resolves the owner and the next step from the same representative event', () => {
    const [issue] = projectIssues([event('e-owner-3', { kind: 'agent.sdk-error', occurredAt: AT })], { nowMs: NOW });
    const entry = getRecoveryEntry('agent.sdk-error')!;
    expect(issue.owner).toBe(entry.owner);
    expect(issue.nextStep).toBe(entry.nextStep);
  });

  it('falls back to the success-only owner map for a kind with no recovery entry', () => {
    const [issue] = projectIssues(
      [event('e-owner-4', { kind: 'container.spawned', severity: 'warn', occurredAt: AT })],
      { nowMs: NOW },
    );
    expect(issue.owner).toBe(SUCCESS_ONLY_OWNERS['container.spawned']);
  });
});

describe('owner facet', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  it('counts before the owner filter, so unselected owners stay visible', () => {
    const all = queryRuntimeBoardIssues(new URLSearchParams());
    if (all.ownerFacet.length < 2) return;

    const [first] = all.ownerFacet;
    const filtered = queryRuntimeBoardIssues(new URLSearchParams(`owners=${encodeURIComponent(first!.owner)}`));

    expect(filtered.ownerFacet.map((f: { owner: string }) => f.owner).sort()).toEqual(
      all.ownerFacet.map((f: { owner: string }) => f.owner).sort(),
    );
    expect(filtered.issues.every((i: { owner: string | null }) => (i.owner ?? '(unowned)') === first!.owner)).toBe(
      true,
    );
  });

  it('treats an absent owner filter as no filter', () => {
    const all = queryRuntimeBoardIssues(new URLSearchParams());
    const empty = queryRuntimeBoardIssues(new URLSearchParams('owners='));

    expect(empty.issues.length).toBe(all.issues.length);
  });
});

it.each([true, false, undefined])(
  'keeps SDK request error impact neutral with retryInFlight=%s',
  async (retryInFlight) => {
    const failed = event('request-error', {
      kind: 'agent.sdk-error',
      detail: {
        classification: 'network',
        rawMessage: 'synthetic request diagnostic',
        ...(retryInFlight === undefined ? {} : { retryInFlight }),
      },
    });
    const projected = projectIssues([failed], { nowMs: Date.parse('2026-07-21T08:05:00Z') })[0];
    expect(projected.impact).toBe('本次模型请求遇到错误；查看回合后续记录，确认是否产生回复或任务结果。');
    expect(projected.impactMessage).toEqual({ key: 'problemCopy.sdkError.impact', params: {} });
    const engine = i18next.createInstance();
    await engine.init({
      resources: problemCopyResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await engine.changeLanguage(locale);
      expect(renderMessage(engine, projected.impactMessage!)).toBe(
        problemCopyResources[locale].translation.problemCopy.sdkError.impact,
      );
    }
    expect(failed.detail.rawMessage).toBe('synthetic request diagnostic');
  },
);

async function settledList(
  params: URLSearchParams,
  options: Parameters<typeof queryRuntimeBoardIssues>[1],
): Promise<ReturnType<typeof queryRuntimeBoardIssues>> {
  queryRuntimeBoardIssues(params, options);
  await new Promise((resolve) => setImmediate(resolve));
  return queryRuntimeBoardIssues(params, options);
}

describe('issue list projection cache', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
  });

  const toolFailure = (tool: string, occurredAt: string) =>
    recordRuntimeEvent({
      severity: 'error',
      summary: 'Synthetic tool failure',
      occurredAt,
      agentGroupId: 'cache-group',
      sessionId: 'cache-session',
      detail: {
        kind: 'agent.mcp-tool-error',
        tool,
        argsRedacted: {},
        exceptionMessage: 'synthetic failure',
        stackTop: 'synthetic.ts:1',
        durationMs: 1,
      },
    });

  function countEventScans(): () => number {
    const db = getDb();
    const prepare = db.prepare.bind(db);
    let scans = 0;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('SELECT * FROM runtime_events WHERE')) scans += 1;
      return prepare(sql);
    }) as typeof db.prepare);
    return () => scans;
  }

  it('serves the default, firing and expired views from one scan', () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_recent_tool', '2026-10-20T11:59:00Z');
    toolFailure('cache_old_tool', '2026-10-05T00:00:00Z');
    const scans = countEventScans();

    const all = queryRuntimeBoardIssues(new URLSearchParams(), { nowMs });
    const firing = queryRuntimeBoardIssues(new URLSearchParams({ states: 'firing' }), { nowMs: nowMs + 1000 });
    const expired = queryRuntimeBoardIssues(new URLSearchParams({ states: 'expired' }), { nowMs: nowMs + 2000 });

    expect(scans()).toBe(1);
    expect(all.issues.map((issue) => issue.state)).toEqual(['firing']);
    expect(firing.issues.map((issue) => issue.issueKey)).toEqual(all.issues.map((issue) => issue.issueKey));
    expect(expired.issues).toHaveLength(1);
    expect(expired.issues[0].state).toBe('expired');
    expect(expired.scannedEventCount).toBe(2);
  });

  it('rescans after a new event, a removal or a changed silence', async () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_first_tool', '2026-10-20T11:00:00Z');
    const scans = countEventScans();
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues).toHaveLength(1);

    toolFailure('cache_second_tool', '2026-10-20T11:30:00Z');
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues).toHaveLength(1);
    expect(scans()).toBe(1);
    const afterInsert = await settledList(new URLSearchParams(), { nowMs });
    expect(afterInsert.issues).toHaveLength(2);
    expect(scans()).toBe(2);

    const key = afterInsert.issues[0].issueKey;
    setIssueAck(key, '2026-10-20T13:00:00Z', 'synthetic silence', '2026-10-20T12:00:00Z');
    const silenced = queryRuntimeBoardIssues(new URLSearchParams(), { nowMs });
    expect(silenced.issues.find((issue) => issue.issueKey === key)?.state).toBe('silenced');
    clearIssueAck(key);
    expect(
      queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues.find((i) => i.issueKey === key)?.state,
    ).toBe('firing');
    expect(scans()).toBe(4);
  });

  it('computes inside the request only when the scope has no projection', () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_only_tool', '2026-10-20T11:00:00Z');
    const scans = countEventScans();
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues).toHaveLength(1);
    expect(scans()).toBe(1);
    queryRuntimeBoardIssues(new URLSearchParams({ sessionId: 'cache-session' }), { nowMs });
    expect(scans()).toBe(2);
  });

  it('answers with the previous projection after a change and renews it once behind the requests', async () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_first_tool', '2026-10-20T11:00:00Z');
    const scans = countEventScans();
    const params = new URLSearchParams();
    const first = queryRuntimeBoardIssues(params, { nowMs });
    toolFailure('cache_second_tool', '2026-10-20T11:30:00Z');
    for (let n = 0; n < 5; n++) {
      expect(queryRuntimeBoardIssues(params, { nowMs: nowMs + n }).issues).toEqual(first.issues);
    }
    expect(scans()).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(scans()).toBe(2);
    expect(queryRuntimeBoardIssues(params, { nowMs: nowMs + 10 }).issues).toHaveLength(2);
    expect(scans()).toBe(2);
  });

  it('recomputes inside the request for the archive view, which nothing polls', () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_old_tool', '2026-10-05T00:00:00Z');
    const archive = new URLSearchParams({ states: 'expired' });
    expect(queryRuntimeBoardIssues(archive, { nowMs }).issues).toHaveLength(1);
    toolFailure('cache_older_tool', '2026-10-04T00:00:00Z');
    expect(queryRuntimeBoardIssues(archive, { nowMs: nowMs + 10 }).issues).toHaveLength(2);
  });

  it('answers a list from the previous projection after the cache lifetime, but not one that is very old', async () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_lifetime_tool', '2026-10-20T11:00:00Z');
    const scans = countEventScans();
    queryRuntimeBoardIssues(new URLSearchParams(), { nowMs });
    queryRuntimeBoardIssues(new URLSearchParams(), { nowMs: nowMs + 31_000 });
    expect(scans()).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(scans()).toBe(2);
    queryRuntimeBoardIssues(new URLSearchParams(), { nowMs: nowMs + 31_000 + 10 * 60_000 });
    expect(scans()).toBe(3);
  });

  it('keeps the previous projection when the recomputation fails and tries again on a later read', async () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_failing_tool', '2026-10-20T11:00:00Z');
    const params = new URLSearchParams();
    queryRuntimeBoardIssues(params, { nowMs });
    toolFailure('cache_after_failure', '2026-10-20T11:30:00Z');
    const db = getDb();
    const prepare = db.prepare.bind(db);
    let failNext = true;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (failNext && sql.startsWith('SELECT * FROM runtime_events WHERE')) {
        failNext = false;
        throw new Error('synthetic scan failure');
      }
      return prepare(sql);
    }) as typeof db.prepare);
    expect(queryRuntimeBoardIssues(params, { nowMs }).issues).toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(queryRuntimeBoardIssues(params, { nowMs }).issues).toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(queryRuntimeBoardIssues(params, { nowMs }).issues).toHaveLength(2);
  });

  it('reads the table edges with two separate lookups that need no scan', () => {
    const statements: string[] = [];
    const db = getDb();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    }) as typeof db.prepare);
    toolFailure('cache_edges_tool', '2026-10-20T11:00:00Z');
    queryRuntimeBoardIssues(new URLSearchParams(), { nowMs: Date.parse('2026-10-20T12:00:00Z') });
    const edges = statements.filter((sql) => /(max|min)\(rowid\)/.test(sql));
    expect(edges.sort()).toEqual([
      'SELECT max(rowid) AS v FROM runtime_events',
      'SELECT min(rowid) AS v FROM runtime_events',
    ]);
    for (const sql of edges) {
      const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((row) => row.detail);
      expect(plan.join(' ')).not.toMatch(/\bSCAN\b/);
    }
  });

  it('notices a table cleared and refilled with the same number of rows', async () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_before_clear', '2026-10-20T11:00:00Z');
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues[0].title).toContain('cache_before_clear');

    await registerTestRoutes().clearEvents();
    toolFailure('cache_after_clear', '2026-10-20T11:00:00Z');

    const after = await settledList(new URLSearchParams(), { nowMs });
    expect(after.issues).toHaveLength(1);
    expect(after.issues[0].title).toContain('cache_after_clear');
  });

  it('re-evaluates when a silence ends, without waiting for the cache lifetime', () => {
    const nowMs = Date.parse('2026-10-20T12:00:00Z');
    toolFailure('cache_silenced_tool', '2026-10-20T11:00:00Z');
    const key = queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues[0].issueKey;
    setIssueAck(key, '2026-10-20T12:00:05Z', 'short silence', '2026-10-20T12:00:00Z');
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs }).issues[0].state).toBe('silenced');
    expect(queryRuntimeBoardIssues(new URLSearchParams(), { nowMs: nowMs + 6000 }).issues[0].state).toBe('firing');
  });
});

describe('issue detail and list share cached projections', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
  });

  const mcpError = (tool: string, occurredAt: string) =>
    recordRuntimeEvent({
      severity: 'error',
      summary: `synthetic failure of ${tool}`,
      agentGroupId: 'cache-test-group',
      occurredAt,
      detail: {
        kind: 'agent.mcp-tool-error',
        tool,
        argsRedacted: {},
        exceptionMessage: 'synthetic failure',
        stackTop: 'synthetic.ts:1',
        durationMs: 1,
      },
    });

  function countTableScans(): () => number {
    const db = getDb();
    const original = db.prepare.bind(db);
    let scans = 0;
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('OFFSET @offset')) scans++;
      return original(sql);
    }) as typeof db.prepare);
    return () => scans;
  }

  function seed(nowMs: number) {
    const base = nowMs - 3_600_000;
    const ids = [] as string[];
    for (let n = 0; n < 5; n++) ids.push(mcpError('cache_tool_a', new Date(base + n * 1000).toISOString()));
    mcpError('cache_tool_b', new Date(base + 10_000).toISOString());
    const first = queryRuntimeBoardIssues(new URLSearchParams({ eventId: ids[0], states: 'firing,resolved,expired' }), {
      nowMs,
    });
    return { keyA: first.resolvedIssueKey!, ids };
  }

  it('answers from a valid list projection without scanning, equal to the scanning path', () => {
    const nowMs = Date.now();
    const { keyA } = seed(nowMs);
    const params = new URLSearchParams({ states: 'firing,resolved,expired' });
    const list = queryRuntimeBoardIssues(params, { nowMs });
    expect(list.complete).toBe(true);
    const listed = list.issues.find((issue) => issue.issueKey === keyA)!;
    expect(listed.occurrences).toHaveLength(3);
    expect(listed.occurrenceCount).toBe(5);

    const scans = countTableScans();
    const cached = queryRuntimeBoardIssue(keyA)!;
    expect(scans()).toBe(0);
    expect(cached.occurrences).toHaveLength(5);

    const scanned = queryRuntimeBoardIssue(keyA, { pageSize: 5_000 })!;
    expect(scans()).toBe(1);
    expect(cached).toEqual(scanned);
    expect(queryRuntimeBoardIssue('no-such-issue-key')).toBeNull();
    expect(scans()).toBe(1);
  });

  it('does not reuse the list projection after an event is written or pruned', async () => {
    const nowMs = Date.now();
    const { keyA } = seed(nowMs);
    const params = new URLSearchParams({ states: 'firing,resolved,expired' });
    queryRuntimeBoardIssues(params, { nowMs });
    expect(queryRuntimeBoardIssue(keyA)!.occurrenceCount).toBe(5);

    mcpError('cache_tool_a', new Date(nowMs - 1000).toISOString());
    const scans = countTableScans();
    expect(queryRuntimeBoardIssue(keyA)!.occurrenceCount).toBe(6);
    expect(scans()).toBe(1);

    const cutoff = new Date(nowMs - 3_600_000 + 1_500);
    expect(pruneRuntimeEvents(cutoff)).toBeGreaterThan(0);
    expect(queryRuntimeBoardIssue(keyA)!.occurrenceCount).toBe(4);
    const afterList = await settledList(params, { nowMs });
    expect(afterList.issues.find((issue) => issue.issueKey === keyA)!.occurrenceCount).toBe(4);
    const afterDetail = queryRuntimeBoardIssue(keyA)!;
    expect(afterDetail.occurrenceCount).toBe(4);
    expect(afterDetail.occurrences.map((event) => event.occurredAt)).not.toContain(
      new Date(nowMs - 3_600_000).toISOString(),
    );
    expect(afterDetail).toEqual(queryRuntimeBoardIssue(keyA, { pageSize: 5_000 }));
  });

  it('answers a detail read from its own scan, not the outdated projection a list read just returned', async () => {
    const nowMs = Date.now();
    const { keyA } = seed(nowMs);
    const params = new URLSearchParams({ states: 'firing,resolved,expired' });
    queryRuntimeBoardIssues(params, { nowMs });
    mcpError('cache_tool_a', new Date(nowMs - 1000).toISOString());
    expect(queryRuntimeBoardIssues(params, { nowMs }).issues.find((i) => i.issueKey === keyA)!.occurrenceCount).toBe(5);
    const scans = countTableScans();
    expect(queryRuntimeBoardIssue(keyA)!.occurrenceCount).toBe(6);
    expect(scans()).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(queryRuntimeBoardIssue(keyA)!.occurrenceCount).toBe(6);
    expect(scans()).toBe(1);
  });

  it('notices a prune that empties a table of the same shape', async () => {
    const nowMs = Date.now();
    const { keyA } = seed(nowMs);
    const params = new URLSearchParams({ states: 'firing,resolved,expired' });
    expect(queryRuntimeBoardIssues(params, { nowMs }).issues.length).toBeGreaterThan(0);
    expect(pruneRuntimeEvents(new Date(nowMs + 1000))).toBe(6);
    expect(queryRuntimeBoardIssue(keyA)).toBeNull();
    expect((await settledList(params, { nowMs })).issues).toEqual([]);
  });

  it('caches a scanned detail per issue when the list projection is bounded, and drops it on change', async () => {
    const nowMs = Date.now();
    const { keyA } = seed(nowMs);
    const insert = getDb().prepare(
      `INSERT INTO runtime_events (id,kind,severity,occurred_at,summary,detail_json,created_at) VALUES (?, 'maintenance.skill-gc', 'info', ?, 'synthetic filler', '{}', ?)`,
    );
    getDb().transaction(() => {
      const occurredAt = new Date(nowMs - 8 * 86_400_000).toISOString();
      for (let n = 0; n < 20_001; n++) insert.run(`cache-filler-${n}`, occurredAt, occurredAt);
    })();
    const params = new URLSearchParams({ states: 'firing,resolved,expired' });
    expect((await settledList(params, { nowMs })).complete).toBe(false);

    const scans = countTableScans();
    const first = queryRuntimeBoardIssue(keyA)!;
    expect(first.occurrenceCount).toBe(5);
    expect(scans()).toBe(1);
    expect(queryRuntimeBoardIssue(keyA)).toEqual(first);
    expect(scans()).toBe(1);

    mcpError('cache_tool_a', new Date(nowMs - 500).toISOString());
    expect(queryRuntimeBoardIssue(keyA)!.occurrenceCount).toBe(6);
    expect(scans()).toBe(2);
  });
});

describe('issue list with more events than its scan bound', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  const dayMs = 24 * 60 * 60 * 1000;

  function insertMcp(id: string, kind: string, agentGroupId: string, occurredAt: string): void {
    const detail =
      kind === 'agent.mcp-tool-error'
        ? { tool: 'test_tool', exceptionMessage: 'synthetic failure' }
        : { tool: 'test_tool', durationMs: 1 };
    getDb()
      .prepare(
        `INSERT INTO runtime_events (id,kind,severity,occurred_at,agent_group_id,summary,detail_json,created_at)
         VALUES (?,?,?,?,?,'synthetic',?,?)`,
      )
      .run(
        id,
        kind,
        kind === 'agent.mcp-tool-error' ? 'warn' : 'info',
        occurredAt,
        agentGroupId,
        JSON.stringify(detail),
        occurredAt,
      );
  }

  it.each([
    ['delivery.outcome-unknown', 'firing'],
    ['delivery.dispatch-failed', 'firing'],
    ['delivery.attachment-missing', 'firing'],
    ['delivery.permanent-cancelled', 'expired'],
  ] as const)(
    'does not confirm a delivery issue when a skipped %s was never delivered',
    async (skippedKind, detailState) => {
      const nowMs = Date.now();
      const at = (ms: number) => new Date(nowMs - ms).toISOString();
      const insert = getDb().prepare(
        `INSERT INTO runtime_events (id,kind,severity,occurred_at,summary,detail_json,created_at)
         VALUES (?,?,?,?,'synthetic delivery',?,?)`,
      );
      const delivery = (id: string, kind: string, messageId: string, occurredAt: string) =>
        insert.run(
          id,
          kind,
          kind === 'delivery.delivered' ? 'info' : 'warn',
          occurredAt,
          JSON.stringify({ channel: 'test-channel', classification: 'runtime', messageId }),
          occurredAt,
        );
      delivery('test-lost', skippedKind, 'test-message-lost', at(3 * dayMs));
      getDb()
        .prepare(
          `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<20000)
           INSERT INTO runtime_events (id,kind,severity,occurred_at,summary,detail_json,created_at)
           SELECT 'test-filler-'||x,'maintenance.skill-gc','info',?,'synthetic filler','{}',? FROM n`,
        )
        .run(at(2 * dayMs), at(2 * dayMs));
      delivery('test-retry', 'delivery.retry-scheduled', 'test-message-ok', at(dayMs));
      delivery('test-delivered', 'delivery.delivered', 'test-message-ok', at(60 * 60 * 1000));

      const params = new URLSearchParams({ eventId: 'test-retry', states: 'firing,resolved,expired' });
      const list = await settledList(params, { nowMs });
      const key = list.resolvedIssueKey!;
      expect(list.complete).toBe(false);
      expect(queryRuntimeBoardIssue(key)).toMatchObject({ state: detailState, occurrenceCount: 2 });
      expect(list.issues.find((issue) => issue.issueKey === key)).toMatchObject({
        state: 'expired',
        stateReason: 'retention_limited',
      });
    },
  );

  it('keeps a recovered issue resolved when only older occurrences of the recovered scope fall outside the scan', async () => {
    const nowMs = Date.now();
    const at = (ms: number) => new Date(nowMs - ms).toISOString();
    insertMcp('test-old-failure', 'agent.mcp-tool-error', 'test-group', at(3 * dayMs));
    getDb()
      .prepare(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<20000)
         INSERT INTO runtime_events (id,kind,severity,occurred_at,summary,detail_json,created_at)
         SELECT 'test-filler-'||x,'maintenance.skill-gc','info',?,'synthetic filler','{}',? FROM n`,
      )
      .run(at(2 * dayMs), at(2 * dayMs));
    insertMcp('test-recent-failure', 'agent.mcp-tool-error', 'test-group', at(dayMs));
    insertMcp('test-success', 'agent.mcp-tool-succeeded', 'test-group', at(60 * 60 * 1000));

    const params = new URLSearchParams({ eventId: 'test-recent-failure', states: 'firing,resolved,expired' });
    const list = await settledList(params, { nowMs });
    const key = list.resolvedIssueKey!;
    expect(list.complete).toBe(false);
    expect(list.issues.find((issue) => issue.issueKey === key)).toMatchObject({
      state: 'resolved',
      stateReason: 'recovered_signal',
    });
    expect(queryRuntimeBoardIssue(key)).toMatchObject({ state: 'resolved', stateReason: 'recovered_signal' });
    expect(queryRecoveredMcpIssues('test-group', nowMs).has(key)).toBe(true);

    insertMcp('test-other-scope-failure', 'agent.mcp-tool-error', 'other-test-group', at(3 * dayMs));
    const uncertain = await settledList(params, { nowMs });
    expect(uncertain.complete).toBe(false);
    expect(uncertain.issues.find((issue) => issue.issueKey === key)).toMatchObject({
      state: 'expired',
      stateReason: 'retention_limited',
    });
  });
});
