import { describe, expect, it } from 'vitest';

import { hostInstall } from '../../shared/extension-host/host-install.js';
import { issueKey } from '../../core/runtime-board/issue-signature.js';
import { issueEffectCopy, projectIssues } from '../../core/runtime-board/query-issues.js';
import { getRecoveryEntry, installRegisteredEventKinds } from '../../core/runtime-board/recovery-registry.js';
import { issueDeepLinkPath } from './issue-deep-link.js';
import type { RuntimeEventSeverity } from '../../shared/contracts/shared/runtime-event-kinds.js';
import type { EventView } from '../../core/runtime-board/types-v2.js';
import { ALL_KINDS } from '../../shared/contracts/shared/runtime-event-kinds.js';
import { alertDecision, BOARD_ONLY_WARNS } from './alert-tiers.js';
import { isSuccessOnlyKind } from '../../core/runtime-board/recovery-registry.js';
import { assertReadable } from '../../shared/notifications/readability.js';
import { evaluateOpsAlerts, initialOpsAlertsState, type OpsAlertEventRow, type OpsAlertsState } from './evaluate.js';
import { opsAlertsHost } from './host-context.js';
import { builtInHostRegistrations } from '../../core/extension-runtime/built-in-registrations.js';

installRegisteredEventKinds(builtInHostRegistrations.eventKinds);

const PANEL = 'https://panel.test';
const withOrigin = (publicOrigin: string) => ({
  ...hostInstall,
  runtimeBoard: { ...hostInstall.runtimeBoard, publicOrigin },
});
opsAlertsHost.set(withOrigin(`${PANEL}/`));

const NOW = new Date('2026-07-14T12:00:00.000Z');

it('keeps weather source incidents and their silence identities independent', () => {
  const events = ['primary', 'fallback'].map((source, index) =>
    row({
      id: `weather-${index}`,
      kind: 'weather.source-degraded',
      severity: 'warn',
      agent_group_id: null,
      summary: `weather failed: ${source}`,
      detail_json: JSON.stringify({ source }),
    }),
  );
  const result = evaluateOpsAlerts(events, armedState(), NOW);
  expect(result.groups).toHaveLength(2);
  expect(expectedKeyFor(events[0])).not.toBe(expectedKeyFor(events[1]));
});

it('pushes a tool service outage at once but holds rejected submissions back until they repeat', () => {
  const failure = (id: string, exceptionMessage: string) =>
    row({
      id,
      kind: 'agent.mcp-tool-error',
      summary: 'MCP tool returned isError: chronicle_write',
      detail_json: JSON.stringify({ tool: 'chronicle_write', exceptionMessage }),
    });
  const rejected = failure('bad-input', 'Error: payload must be a JSON object');
  const first = evaluateOpsAlerts([rejected], armedState(), NOW);
  expect(first.text).toBeNull();
  expect(first.state.suppressedUntil).toEqual({});
  const outage = evaluateOpsAlerts([failure('offline', 'connect ECONNREFUSED 192.0.2.16:3001')], first.state, NOW);
  expect(outage.notice?.headline).toBe('Pinejay 的一个工具用不了');
  expect(outage.text).toContain('工具服务连不上');
  expect(outage.text).not.toContain('chronicle_write');
  const unknown = evaluateOpsAlerts([failure('unknown', 'Unexpected internal exception')], armedState(), NOW);
  expect(unknown.notice?.headline).toBe('Pinejay 的一个工具出错了');
});

it('pushes an email fetch stall without a cooldown and stays quiet about its recovery', () => {
  const stale = row({
    id: 'email-stale',
    kind: 'email.fetch-stale',
    severity: 'warn',
    agent_group_id: null,
    summary: '邮件配置文件缺失，邮件抓取已停止；上次成功抓取在 384 小时前',
    detail_json: JSON.stringify({ reason: 'config-missing', configPath: '/code/config/email-accounts.yaml' }),
  });
  const first = evaluateOpsAlerts([stale], armedState(), NOW);
  expect(first.notice?.headline).toBe('邮件抓取停了');
  expect(first.notice?.viewUrl).toBe(`${PANEL}${issueDeepLinkPath(expectedKeyFor(stale))}`);
  expect(first.text).not.toContain('email.fetch-stale');
  expect(first.state.suppressedUntil['email.fetch-stale:-']).toBe(NOW.toISOString());

  const recovered = row({
    id: 'email-recovered',
    kind: 'email.fetch-recovered',
    severity: 'warn',
    agent_group_id: null,
    occurred_at: '2026-07-14T11:59:30.000Z',
    summary: '邮件抓取已恢复',
    detail_json: JSON.stringify({ reason: 'config-missing' }),
  });
  const second = evaluateOpsAlerts([recovered], first.state, NOW);
  expect(second.text).toBeNull();
});

it.each([
  ['weather.source-recovered', false],
  ['backup.recovered', false],
  ['email.fetch-recovered', false],
] as const)('shows %s as a resolved receipt, notifying the operator: %s', (kind, notifies) => {
  const receipt = row({
    id: 'test-recovery',
    kind,
    severity: 'warn',
    summary: 'test service recovered',
    detail_json: JSON.stringify({ source: 'test-source', target: 'test-backup' }),
  });
  const text = evaluateOpsAlerts([receipt], armedState(), NOW).text;
  expect(notifies).toBe(false);
  expect(text).toBeNull();
  const view: EventView = {
    id: receipt.id,
    kind,
    severity: 'warn',
    occurredAt: receipt.occurred_at,
    agentGroupId: receipt.agent_group_id,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: receipt.summary,
    detail: JSON.parse(receipt.detail_json),
  };
  expect(projectIssues([view], { nowMs: NOW.getTime() })[0].state).toBe('resolved');
});

const HOUR_MS = 3_600_000;
const DEFAULT_COOLDOWN_MS = 6 * HOUR_MS;

function suppressedUntilFor(ms: number, from: Date = NOW): string {
  return new Date(from.getTime() + ms).toISOString();
}

function row(overrides: Partial<OpsAlertEventRow>): OpsAlertEventRow {
  return {
    id: 'evt-1',
    kind: 'schedule.task-failed-after-max-retries',
    severity: 'error',
    occurred_at: '2026-07-14T11:59:00.000Z',
    agent_group_id: 'feed_intel',
    summary: 'Task failed after max retries',
    detail_json: '{}',
    ...overrides,
    created_at: overrides.created_at ?? overrides.occurred_at ?? '2026-07-14T11:59:00.000Z',
  };
}

function armedState(overrides: Partial<OpsAlertsState> = {}): OpsAlertsState {
  return { watermark: '2026-07-14T11:00:00.000Z', suppressedUntil: {}, ...overrides };
}

function rowToEventView(sourceRow: OpsAlertEventRow, kindOverride?: string): EventView {
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(sourceRow.detail_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  } catch {}
  return {
    id: sourceRow.id,
    kind: kindOverride ?? sourceRow.kind,
    severity: sourceRow.severity as RuntimeEventSeverity,
    occurredAt: sourceRow.occurred_at,
    agentGroupId: sourceRow.agent_group_id,
    sessionId: null,
    taskId: null,
    causationId: null,
    summary: sourceRow.summary,
    detail,
  };
}

function expectedKeyFor(sourceRow: OpsAlertEventRow, kindOverride?: string): string {
  return issueKey(rowToEventView(sourceRow, kindOverride));
}

describe('evaluateOpsAlerts', () => {
  it('first run only arms the watermark — no alert for historical events', () => {
    const result = evaluateOpsAlerts([], initialOpsAlertsState(), NOW);
    expect(result.text).toBeNull();
    expect(result.state.watermark).toBe(NOW.toISOString());
  });

  it('alerts on an error event and stamps the dedupe key', () => {
    const result = evaluateOpsAlerts([row({})], armedState(), NOW);
    expect(result.notice?.headline).toBe('定时任务重试用完了');
    expect(result.text).not.toContain('schedule.task-failed-after-max-retries');
    expect(result.state.suppressedUntil['schedule.task-failed-after-max-retries:feed_intel']).toBe(
      suppressedUntilFor(DEFAULT_COOLDOWN_MS),
    );
  });

  it('advances the watermark even when nothing is alertable', () => {
    const transient = row({
      kind: 'delivery.retry-scheduled',
      occurred_at: '2026-07-14T11:58:00.000Z',
    });
    const result = evaluateOpsAlerts([transient], armedState(), NOW);
    expect(result.text).toBeNull();
    expect(result.state.watermark).toBe('2026-07-14T11:58:00.000Z');
  });

  it('advances the watermark by when a row was stored, not when it happened', () => {
    const late = row({ occurred_at: '2026-07-14T10:30:00.000Z', created_at: '2026-07-14T11:58:00.000Z' });
    const result = evaluateOpsAlerts([late], armedState(), NOW);
    expect(result.groups).toHaveLength(1);
    expect(result.state.watermark).toBe('2026-07-14T11:58:00.000Z');
  });

  it('excludes opt-out error kinds and unlisted warns', () => {
    const events = [
      row({ kind: 'delivery.retry-scheduled' }),
      row({ id: 'evt-2', kind: 'custom.kind-unregistered', severity: 'warn' }),
    ];
    const result = evaluateOpsAlerts(events, armedState(), NOW);
    expect(result.text).toBeNull();
  });

  it('alerts allowlisted warns and unwraps the carrier originalKind', () => {
    const carrier = row({
      kind: 'observability.event-write-failed',
      severity: 'warn',
      agent_group_id: 'talk_agent',
      summary: 'runtime event write failed',
      detail_json: JSON.stringify({
        kind: 'observability.event-write-failed',
        originalKind: 'runtime-events-harvest-failed',
        error: 'harvest read error',
      }),
    });
    const result = evaluateOpsAlerts([carrier], armedState(), NOW);
    expect(result.groups.map((group) => group.label)).toEqual(['runtime-events-harvest-failed']);
    expect(result.notice?.headline).toBe('有运行记录没能写入');
    expect(result.text).not.toContain('observability.event-write-failed');
    expect(result.state.suppressedUntil['runtime-events-harvest-failed:talk_agent']).toBe(
      suppressedUntilFor(24 * HOUR_MS),
    );
  });

  it('suppresses a key inside its cooldown window and re-alerts after it', () => {
    const suppressedUntil = { 'schedule.task-failed-after-max-retries:feed_intel': '2026-07-14T14:00:00.000Z' };
    const inWindow = evaluateOpsAlerts([row({})], armedState({ suppressedUntil }), NOW);
    expect(inWindow.text).toBeNull();

    const later = new Date('2026-07-14T14:30:00.000Z');
    const afterWindow = evaluateOpsAlerts([row({})], armedState({ suppressedUntil }), later);
    expect(afterWindow.groups.map((group) => group.key)).toEqual(['schedule.task-failed-after-max-retries:feed_intel']);
  });

  it('groups repeats of the same (kind, group) into one counted problem', () => {
    const events = [
      row({ id: 'evt-1', summary: 'first failure' }),
      row({ id: 'evt-2', occurred_at: '2026-07-14T11:59:30.000Z', summary: 'latest failure' }),
    ];
    const result = evaluateOpsAlerts(events, armedState(), NOW);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.count).toBe(2);
    expect(result.text).toContain('连续失败 2 次');
    expect(result.text).not.toContain('first failure');
  });

  it('groups review auth failures fleet-wide by provider instead of per group', () => {
    const detail = JSON.stringify({
      kind: 'agent.review-fork-failed',
      provider: 'claude',
      errorMessage: 'Not logged in. Please run /login',
    });
    const result = evaluateOpsAlerts(
      [
        row({
          id: 'r1',
          kind: 'agent.review-fork-failed',
          severity: 'critical',
          agent_group_id: 'group-a',
          detail_json: detail,
        }),
        row({
          id: 'r2',
          kind: 'agent.review-fork-failed',
          severity: 'critical',
          agent_group_id: 'group-b',
          detail_json: detail,
        }),
      ],
      armedState(),
      NOW,
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      label: 'agent.review-fork-failed:claude:auth',
      agentGroupId: null,
      count: 2,
    });
    expect(result.state.suppressedUntil['agent.review-fork-failed:claude:auth:-']).toBe(
      suppressedUntilFor(DEFAULT_COOLDOWN_MS),
    );
  });

  it('keeps review runtime and timeout failures scoped to their agent group', () => {
    const timeout = (id: string, group: string) =>
      row({
        id,
        kind: 'agent.review-fork-failed',
        agent_group_id: group,
        detail_json: JSON.stringify({
          kind: 'agent.review-fork-failed',
          provider: 'codex',
          errorMessage: 'review timed out',
          classification: 'network',
        }),
      });
    const result = evaluateOpsAlerts([timeout('t1', 'group-a'), timeout('t2', 'group-b')], armedState(), NOW);
    expect(result.groups.map((group) => group.agentGroupId).sort()).toEqual(['group-a', 'group-b']);
    expect(result.state.suppressedUntil['agent.review-fork-failed:group-a']).toBe(
      suppressedUntilFor(DEFAULT_COOLDOWN_MS),
    );
    expect(result.state.suppressedUntil['agent.review-fork-failed:group-b']).toBe(
      suppressedUntilFor(DEFAULT_COOLDOWN_MS),
    );
  });

  it('caps lines, folds the rest, and leaves folded keys unstamped', () => {
    const events = Array.from({ length: 10 }, (_, i) =>
      row({
        id: `evt-${i}`,
        kind: `custom.kind-${i}`,
        agent_group_id: `group-${i}`,
        occurred_at: `2026-07-14T11:59:0${Math.min(i, 9)}.000Z`,
      }),
    );
    const result = evaluateOpsAlerts(events, armedState(), NOW, new Map(), new Set(), new Map(), (id) => `Agent ${id}`);
    expect(result.notice?.headline).toBe('有 10 个问题要处理');
    expect(result.notice?.body).toHaveLength(9);
    expect(result.text).toContain('另有 2 个问题在问题页');
    const stamped = Object.keys(result.state.suppressedUntil);
    expect(stamped).toHaveLength(8);
  });

  it('orders errors before warns', () => {
    const events = [
      row({
        id: 'evt-w',
        kind: 'agent.unknown-destination',
        severity: 'warn',
        agent_group_id: 'qa_agent',
        summary: 'unknown destination',
      }),
      row({ id: 'evt-e', summary: 'task failed' }),
    ];
    const result = evaluateOpsAlerts(events, armedState(), NOW);
    expect(result.groups.map((group) => group.severity)).toEqual(['error', 'warn']);
  });

  it("returns the alerted groups (severity/agentGroupId/representative) for index.ts's card-posting", () => {
    const r = row({});
    const result = evaluateOpsAlerts([r], armedState(), NOW);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({ severity: 'error', agentGroupId: 'feed_intel', representative: r });
  });

  it('groups is empty whenever text is null', () => {
    const transient = row({ kind: 'delivery.retry-scheduled' });
    const result = evaluateOpsAlerts([transient], armedState(), NOW);
    expect(result.text).toBeNull();
    expect(result.groups).toEqual([]);
  });

  describe('operator ack suppression (batch B2, item 4)', () => {
    it('suppresses a row whose issueKey has an active ack, even though it would otherwise alert', () => {
      const r = row({});
      const acks = new Map([[expectedKeyFor(r), { until: '2026-07-14T13:00:00.000Z', reason: '操作员静默 24 小时' }]]);
      const result = evaluateOpsAlerts([r], armedState(), NOW, acks);
      expect(result.text).toBeNull();
      expect(result.groups).toEqual([]);
    });

    it('does NOT suppress once the ack has expired (until in the past)', () => {
      const r = row({});
      const acks = new Map([[expectedKeyFor(r), { until: '2026-07-14T11:00:00.000Z', reason: 'stale ack' }]]);
      const result = evaluateOpsAlerts([r], armedState(), NOW, acks);
      expect(result.groups).toHaveLength(1);
    });

    it('an acked row still advances the watermark — it must not be rescanned forever', () => {
      const r = row({});
      const acks = new Map([[expectedKeyFor(r), { until: '2026-07-15T00:00:00.000Z', reason: null }]]);
      const result = evaluateOpsAlerts([r], armedState(), NOW, acks);
      expect(result.state.watermark).toBe(r.occurred_at);
    });

    it('an ack for a DIFFERENT issueKey does not suppress this row', () => {
      const r = row({});
      const acks = new Map([['issue-v1-unrelated0000000000', { until: '2026-07-15T00:00:00.000Z', reason: null }]]);
      const result = evaluateOpsAlerts([r], armedState(), NOW, acks);
      expect(result.text).not.toBeNull();
    });

    it('defaults to no acks when the 4th argument is omitted', () => {
      const result = evaluateOpsAlerts([row({})], armedState(), NOW);
      expect(result.text).not.toBeNull();
    });
  });

  describe('agent.sdk-error classification triage (round-8 batch B1)', () => {
    const sdkErrorRow = (overrides: Partial<OpsAlertEventRow> = {}) =>
      row({
        kind: 'agent.sdk-error',
        summary: 'Agent SDK error',
        detail_json: JSON.stringify({
          kind: 'agent.sdk-error',
          classification: 'network',
          rawMessage: 'API retry',
          retryInFlight: true,
        }),
        ...overrides,
      });

    it('(a) a self-heal network row (retryInFlight) produces no alert text', () => {
      const result = evaluateOpsAlerts([sdkErrorRow()], armedState(), NOW);
      expect(result.text).toBeNull();
    });

    it('(a2) a network row WITHOUT retryInFlight is held back until it repeats', () => {
      const r = sdkErrorRow({
        detail_json: JSON.stringify({
          kind: 'agent.sdk-error',
          classification: 'network',
          rawMessage: 'Internal server error',
        }),
      });
      const once = evaluateOpsAlerts([r], armedState(), NOW);
      expect(once.text).toBeNull();
      expect(once.state.suppressedUntil).toEqual({});
      const repeated = evaluateOpsAlerts(
        [r],
        armedState(),
        NOW,
        new Map(),
        new Set(),
        new Map([[expectedKeyFor(r), 3]]),
      );
      expect(repeated.groups.map((group) => group.label)).toEqual(['agent.sdk-error:network']);
      expect(repeated.text).toContain('连续失败 3 次');
    });

    it('(a3) retryInFlight on a NON-excluded classification does not suppress it', () => {
      const r = sdkErrorRow({
        detail_json: JSON.stringify({
          kind: 'agent.sdk-error',
          classification: 'auth',
          rawMessage: 'invalid api key',
          retryInFlight: true,
        }),
      });
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.groups.map((group) => group.label)).toEqual(['agent.sdk-error:auth']);
      expect(result.text).toContain('模型登录已失效');
    });

    it("(b) a classification='unknown' row still alerts under the default cooldown", () => {
      const r = sdkErrorRow({
        detail_json: JSON.stringify({ kind: 'agent.sdk-error', classification: 'unknown', rawMessage: 'boom' }),
      });
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.groups.map((group) => group.label)).toEqual(['agent.sdk-error:unknown']);
      expect(result.state.suppressedUntil[`agent.sdk-error:unknown:${r.agent_group_id}`]).toBe(
        suppressedUntilFor(DEFAULT_COOLDOWN_MS),
      );
    });

    it('(c) a row whose detail_json is malformed still alerts, unqualified (fail-open)', () => {
      const r = sdkErrorRow({ detail_json: '{"classification":"network","retryInFlight":true' });
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.groups.map((group) => group.label)).toEqual(['agent.sdk-error']);
      expect(result.state.suppressedUntil[`agent.sdk-error:${r.agent_group_id}`]).toBe(
        suppressedUntilFor(DEFAULT_COOLDOWN_MS),
      );
    });

    it('(d) a network row followed shortly by an unknown row in the same agent group: the unknown one still alerts', () => {
      const group = 'feed_intel';
      const legacyNetworkStampKey = `agent.sdk-error:${group}`;
      const unknownRow = sdkErrorRow({
        id: 'evt-unknown',
        agent_group_id: group,
        occurred_at: '2026-07-14T11:59:30.000Z',
        detail_json: JSON.stringify({ kind: 'agent.sdk-error', classification: 'unknown', rawMessage: 'boom' }),
      });
      const state = armedState({
        suppressedUntil: { [legacyNetworkStampKey]: '2026-07-14T17:55:00.000Z' },
      });
      const result = evaluateOpsAlerts([unknownRow], state, NOW);
      expect(result.groups.map((group) => group.label)).toEqual(['agent.sdk-error:unknown']);
      expect(result.state.suppressedUntil[`agent.sdk-error:unknown:${group}`]).toBe(
        suppressedUntilFor(DEFAULT_COOLDOWN_MS),
      );
    });
  });

  describe('view link and wording from the problems page', () => {
    it('links a single problem to the issue whose key the shared issue-signature algorithm gives', () => {
      const r = row({});
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.notice?.viewUrl).toBe(`${PANEL}${issueDeepLinkPath(expectedKeyFor(r))}`);
    });

    it('links several problems to the problems page itself', () => {
      const events = [row({}), row({ id: 'evt-2', agent_group_id: 'other', kind: 'container.exited' })];
      const result = evaluateOpsAlerts(events, armedState(), NOW);
      expect(result.notice?.viewUrl).toBe(`${PANEL}/runtime/problems`);
    });

    it('leaves the link out when the panel has no public address', () => {
      opsAlertsHost.set(withOrigin(''));
      try {
        const result = evaluateOpsAlerts([row({ kind: 'custom.kind-unregistered' })], armedState(), NOW);
        expect(result.notice?.viewUrl).toBeNull();
        expect(result.text).not.toContain('127.0.0.1');
      } finally {
        opsAlertsHost.set(withOrigin(`${PANEL}/`));
      }
    });

    it('uses the current product and page names', () => {
      const result = evaluateOpsAlerts([row({})], armedState(), NOW);
      expect(result.text).not.toMatch(/NanoClaw|Runtime Board|Incidents/);
    });

    it('takes the effect and next step from the problems page copy when there is no short wording', () => {
      const r = row({ kind: 'delivery.something-new' });
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      const page = issueEffectCopy(rowToEventView(r));
      expect(page.impact).toBeTruthy();
      expect(result.notice?.body.join('')).toContain(String(page.impact).replace(/[。.\s]+$/, ''));
      expect(result.notice?.body.join('')).toContain(String(page.recommendation).replace(/[。.\s]+$/, ''));
      assertReadable(result.text!);
    });

    it('shows a plain line and the problems link for an event type the page has no description for', () => {
      const r = row({ kind: 'custom.kind-unregistered' });
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.notice).toMatchObject({
        headline: '后台有一项运行异常',
        body: ['详情在问题页。'],
        viewUrl: `${PANEL}${issueDeepLinkPath(expectedKeyFor(r))}`,
      });
      assertReadable(result.text!);
    });

    it('computes the view link from the raw carrier kind, not the unwrapped display label', () => {
      const carrier = row({
        kind: 'observability.event-write-failed',
        severity: 'warn',
        agent_group_id: 'talk_agent',
        summary: 'runtime event write failed',
        detail_json: JSON.stringify({
          kind: 'observability.event-write-failed',
          originalKind: 'runtime-events-harvest-failed',
          error: 'harvest read error',
          aggregated: true,
          count: 7,
          windowStart: '2026-07-14T11:00:00.000Z',
          windowEnd: '2026-07-14T11:59:00.000Z',
        }),
      });
      const result = evaluateOpsAlerts([carrier], armedState(), NOW);
      const correctKey = expectedKeyFor(carrier);
      const wrongKeyIfUnwrapped = expectedKeyFor(carrier, 'runtime-events-harvest-failed');
      expect(correctKey).not.toBe(wrongKeyIfUnwrapped);
      expect(result.notice?.viewUrl).toContain(`issue=${correctKey}`);
      expect(result.notice?.viewUrl).not.toContain(wrongKeyIfUnwrapped);
    });

    it('links every review-fork auth problem to the same host-scoped issue whichever group contributed the latest occurrence', () => {
      const detail = JSON.stringify({
        kind: 'agent.review-fork-failed',
        provider: 'claude',
        errorMessage: 'Not logged in. Please run /login',
      });
      const r1 = row({
        id: 'r1',
        kind: 'agent.review-fork-failed',
        severity: 'critical',
        agent_group_id: 'group-a',
        detail_json: detail,
      });
      const r2 = row({
        id: 'r2',
        kind: 'agent.review-fork-failed',
        severity: 'critical',
        agent_group_id: 'group-b',
        detail_json: detail,
        occurred_at: '2026-07-14T11:59:30.000Z',
      });
      const result = evaluateOpsAlerts([r1, r2], armedState(), NOW);
      expect(expectedKeyFor(r1)).toBe(expectedKeyFor(r2));
      expect(result.notice?.viewUrl).toContain(`issue=${expectedKeyFor(r2)}`);
    });
  });

  describe('full-chain consistency for the dedicated agent.unknown-destination / agent.no-message-blocks kinds', () => {
    it('agent.unknown-destination: emit -> shared issueKey -> issues-page title -> DM deep link + next-step all agree', () => {
      const r = row({
        kind: 'agent.unknown-destination',
        severity: 'warn',
        agent_group_id: 'talk_agent',
        summary: 'Unknown destination "old_ops_channel" — dropping message block',
        detail_json: JSON.stringify({
          kind: 'agent.unknown-destination',
          toName: 'old_ops_channel',
          droppedBodyPreview: 'the weekly digest is ready',
          channelType: 'telegram',
          platformId: '-1001234',
          threadId: null,
        }),
      });

      const expectedIssueKey = expectedKeyFor(r);

      const issues = projectIssues([rowToEventView(r)], { nowMs: NOW.getTime() });
      expect(issues).toHaveLength(1);
      expect(issues[0].issueKey).toBe(expectedIssueKey);
      expect(issues[0].title).toBe('消息目的地未注册：old_ops_channel');
      expect(issues[0].nextStep).toBe(getRecoveryEntry('agent.unknown-destination')?.nextStep);

      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.groups.map((group) => group.label)).toEqual(['agent.unknown-destination']);
      expect(result.text).not.toContain('observability.event-write-failed');
      expect(result.notice?.viewUrl).toBe(`${PANEL}${issueDeepLinkPath(expectedIssueKey)}`);
      expect(result.text).toContain('这条消息被丢弃了');
    });

    it('agent.no-message-blocks: emit -> shared issueKey -> issues-page title -> DM deep link + next-step all agree', () => {
      const r = row({
        kind: 'agent.no-message-blocks',
        severity: 'warn',
        agent_group_id: 'qa_agent',
        summary: 'Agent output had no <message> blocks and no fallback channel',
        detail_json: JSON.stringify({
          kind: 'agent.no-message-blocks',
          droppedTextLength: 812,
          droppedTextPreview: 'here is the summary you asked for',
          channelType: 'telegram',
          platformId: '-1009876',
          threadId: null,
        }),
      });

      const expectedIssueKey = expectedKeyFor(r);

      const issues = projectIssues([rowToEventView(r)], { nowMs: NOW.getTime() });
      expect(issues).toHaveLength(1);
      expect(issues[0].issueKey).toBe(expectedIssueKey);
      expect(issues[0].title).toBe('Agent 输出未生成任何消息');
      expect(issues[0].nextStep).toBe(getRecoveryEntry('agent.no-message-blocks')?.nextStep);

      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.groups.map((group) => group.label)).toEqual(['agent.no-message-blocks']);
      expect(result.text).not.toContain('observability.event-write-failed');
      expect(result.notice?.viewUrl).toBe(`${PANEL}${issueDeepLinkPath(expectedIssueKey)}`);
      expect(result.text).toContain('这一轮没有产生可发送的消息');
    });
  });
});

describe('alert tiers', () => {
  const sdkError = (
    classification: string,
    extra: Record<string, unknown> = {},
    overrides: Partial<OpsAlertEventRow> = {},
  ) =>
    row({
      kind: 'agent.sdk-error',
      summary: 'Agent SDK error',
      detail_json: JSON.stringify({ kind: 'agent.sdk-error', classification, ...extra }),
      ...overrides,
    });
  const mcp = (exceptionMessage: string, id = 'mcp-1') =>
    row({
      id,
      kind: 'agent.mcp-tool-error',
      detail_json: JSON.stringify({ tool: 'chronicle_write', exceptionMessage }),
    });

  it.each([
    ['rejected tool input', () => mcp('Error: payload must be a JSON object')],
    ['task outcome', () => row({ kind: 'task.outcome' })],
    ['delivery retry', () => row({ kind: 'delivery.retry-scheduled' })],
    ['rate-limited model request', () => sdkError('rate-limit')],
    ['network model error', () => sdkError('network')],
    ['unknown tool outcome', () => row({ kind: 'agent.tool-outcome-unknown', severity: 'warn' })],
    ['dropped route', () => row({ kind: 'routing.dropped', severity: 'warn' })],
    ['rejected learning preflight', () => row({ kind: 'learning.preflight-rejected', severity: 'warn' })],
    ['unclassified warn', () => row({ kind: 'custom.kind-unregistered', severity: 'warn' })],
    ['source recovery', () => row({ kind: 'weather.source-recovered', severity: 'warn', agent_group_id: null })],
  ])('does not push %s, and gives it no cooldown', (_name, make) => {
    const result = evaluateOpsAlerts([make()], armedState(), NOW);
    expect(result.text).toBeNull();
    expect(result.groups).toEqual([]);
    expect(result.state.suppressedUntil).toEqual({});
  });

  it.each([
    ['tool service outage', () => mcp('connect ECONNREFUSED 192.0.2.16:3001')],
    ['login expired', () => sdkError('auth')],
    ['quota used up', () => sdkError('quota')],
    ['model error that is not transient', () => sdkError('unknown')],
    ['delivery given up', () => row({ kind: 'delivery.permanent-cancelled' })],
    ['container exited', () => row({ kind: 'container.exited' })],
    ['extension handler failed', () => row({ kind: 'extension.handler-failed' })],
    [
      'event write failed',
      () => row({ kind: 'observability.event-write-failed', severity: 'warn', detail_json: '{"originalKind":"x"}' }),
    ],
    [
      'weather source degraded',
      () =>
        row({
          kind: 'weather.source-degraded',
          severity: 'warn',
          agent_group_id: null,
          detail_json: JSON.stringify({ source: 'primary' }),
        }),
    ],
    ['unclassified error', () => row({ kind: 'custom.kind-unregistered' })],
  ])('pushes %s at once', (_name, make) => {
    const result = evaluateOpsAlerts([make()], armedState(), NOW);
    expect(result.groups).toHaveLength(1);
    expect(Object.keys(result.state.suppressedUntil)).toHaveLength(1);
    assertReadable(result.text!);
  });

  it('pushes a held-back problem once it repeats, and a held-back group does not block it later', () => {
    const first = evaluateOpsAlerts([sdkError('rate-limit', {}, { id: 's1' })], armedState(), NOW);
    expect(first.text).toBeNull();
    expect(first.state.suppressedUntil).toEqual({});

    const later = sdkError('rate-limit', {}, { id: 's3', occurred_at: '2026-07-14T11:59:50.000Z' });
    const recent = new Map([[expectedKeyFor(later), 3]]);
    const second = evaluateOpsAlerts([later], first.state, NOW, new Map(), new Set(), recent);
    expect(second.groups).toHaveLength(1);
    expect(second.text).toContain('连续失败 3 次');
    expect(second.state.suppressedUntil['agent.sdk-error:rate-limit:feed_intel']).toBe(
      suppressedUntilFor(DEFAULT_COOLDOWN_MS),
    );
  });

  it('shows one problem in the agreed words, with the agent display name', () => {
    const events = [1, 2, 3].map((n) => sdkError('auth', {}, { id: `auth-${n}`, agent_group_id: 'soul' }));
    const result = evaluateOpsAlerts(events, armedState(), NOW, new Map(), new Set(), new Map(), (id) =>
      id === 'soul' ? 'Soul' : null,
    );
    expect(result.notice).toMatchObject({
      headline: 'Soul 暂时回复不了',
      body: ['模型登录已失效，连续失败 3 次。需要重新登录。'],
    });
    assertReadable(result.text!);
    expect(result.text).not.toContain('soul');
  });

  it('merges several problems into one numbered list, without internal names', () => {
    const events = [
      ...[1, 2].map((n) => sdkError('auth', {}, { id: `auth-${n}`, agent_group_id: 'soul' })),
      row({ id: 'del', kind: 'delivery.permanent-cancelled', agent_group_id: 'soul' }),
      row({ id: 'exit', kind: 'container.exited', agent_group_id: 'helper' }),
    ];
    const names: Record<string, string> = { soul: 'Soul', helper: 'Helper' };
    const result = evaluateOpsAlerts(
      events,
      armedState(),
      NOW,
      new Map(),
      new Set(),
      new Map(),
      (id) => names[id] ?? null,
    );
    expect(result.notice?.headline).toBe('有 3 个问题要处理');
    expect(result.notice?.body).toEqual(['1. Soul 暂时回复不了', '2. 有一条消息没送到', '3. Helper 的运行意外中断']);
    assertReadable(result.text!);
    expect(result.notice?.viewUrl).toBe(`${PANEL}/runtime/problems`);
  });

  it('renders every wording category through the readability check', () => {
    const rows = [
      sdkError('auth'),
      sdkError('quota'),
      sdkError('unknown'),
      mcp('connect ECONNREFUSED 192.0.2.16:3001'),
      mcp('Unexpected internal exception'),
      row({ kind: 'delivery.permanent-cancelled' }),
      row({ kind: 'container.exited' }),
      row({ kind: 'container.killed' }),
      row({ kind: 'extension.handler-failed' }),
      row({ kind: 'observability.event-write-failed', severity: 'warn' }),
      row({ kind: 'custom.kind-unregistered' }),
    ];
    for (const r of rows) {
      const result = evaluateOpsAlerts([r], armedState(), NOW);
      expect(result.text, r.kind).not.toBeNull();
      assertReadable(result.text!);
    }
    const recent = new Map([[expectedKeyFor(mcp('Error: payload must be a JSON object')), 3]]);
    const rejected = evaluateOpsAlerts(
      [mcp('Error: payload must be a JSON object')],
      armedState(),
      NOW,
      new Map(),
      new Set(),
      recent,
    );
    assertReadable(rejected.text!);
  });
});

describe('wording coverage', () => {
  const pushable = (ALL_KINDS as readonly string[]).flatMap((kind) =>
    (['warn', 'error'] as const)
      .filter(
        (severity) =>
          !isSuccessOnlyKind(kind) &&
          getRecoveryEntry(kind) !== undefined &&
          !/[.-]recovered$/.test(kind) &&
          !(severity === 'error' && BOARD_ONLY_WARNS.has(kind)) &&
          alertDecision({ kind, severity, detail: {} }).tier !== 'never',
      )
      .map((severity) => [kind, severity] as const),
  );

  it('covers a broad set of registered event types', () => {
    expect(new Set(pushable.map(([kind]) => kind)).size).toBeGreaterThan(55);
  });

  it.each(pushable)('gives %s (%s) a plain title and what it means, not the fallback', (kind, severity) => {
    const rows = [1, 2, 3].map((n) => row({ id: `cov-${n}`, kind, severity, detail_json: '{}' }));
    const result = evaluateOpsAlerts(rows, armedState(), NOW, new Map(), new Set(), new Map(), () => 'Soul');
    expect(result.notice, kind).not.toBeNull();
    expect(result.notice?.headline).not.toBe('后台有一项运行异常');
    expect(result.notice?.headline).not.toMatch(/有一项后台异常/);
    expect(result.notice?.body.join('')).not.toBe('详情在问题页。');
    expect(result.text).not.toContain(kind);
    assertReadable(result.text!);
  });

  it('tells a new, unregistered type apart by agent name, and merges identical titles', () => {
    const named = evaluateOpsAlerts(
      [row({ kind: 'custom.kind-new' })],
      armedState(),
      NOW,
      new Map(),
      new Set(),
      new Map(),
      () => 'Soul',
    );
    expect(named.notice?.headline).toBe('Soul 有一项后台异常');
    const events = ['a', 'b', 'c'].map((n) => row({ id: `n${n}`, kind: `custom.kind-${n}`, agent_group_id: null }));
    const merged = evaluateOpsAlerts([...events, row({ id: 'exit', kind: 'container.exited' })], armedState(), NOW);
    expect(merged.notice?.body).toEqual(['1. 3 个后台问题', '2. Pinejay 的运行意外中断']);
  });

  it('says what to do when the X login expires', () => {
    const result = evaluateOpsAlerts(
      [row({ kind: 'x-auth.session-expired', severity: 'warn', agent_group_id: null })],
      armedState(),
      NOW,
    );
    expect(result.notice?.headline).toBe('X 的登录失效了');
    expect(result.text).toContain('重新同步 X 登录');
  });
});
