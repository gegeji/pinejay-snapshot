import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-ops-alerts';

const mocks = vi.hoisted(() => ({
  resolveBackendSession: vi.fn(),
  writeOutboundDirect: vi.fn(),
}));

vi.mock('../../core/session/session-manager.js', () => ({
  resolveBackendSession: mocks.resolveBackendSession,
  writeOutboundDirect: mocks.writeOutboundDirect,
}));

vi.mock('../../core/approvals/primitive.js', async (importActual) => ({
  ...(await importActual<typeof import('../../core/approvals/primitive.js')>()),
  registerApprovalHandler: vi.fn(),
}));

import { makeAckStore } from '../../shared/db/ack-store.js';
import { closeDb, createAgentGroup, createMessagingGroup, getDb } from '../../shared/db/index.js';
import { getAllIssueAcks, setIssueAck } from '../../shared/db/issue-acks.js';
import { createUser } from '../../core/permissions/db/users.js';
import { grantRole } from '../../core/permissions/db/user-roles.js';
import { createSession, getPendingApprovalsByAction } from '../../shared/db/sessions.js';
import { createLogicalChannel, createLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { log } from '../../shared/log.js';
import { handleSilenceCallback, silenceCallbackData } from './silence-callback.js';
import { armOpsAlertsWatermark, startOpsAlerts, stopOpsAlerts } from './index.js';
import { computeIssueKey } from './evaluate.js';
import { opsAlertsHost } from './host-context.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

opsAlertsHost.set({ ...hostInstall, dataDir: TEST_DIR });

const STATE_FILE = path.join(TEST_DIR, 'ops-alerts-state.json');
const NO_SECOND_TICK_MS = 60 * 60_000;

interface PersistedWatermarkFixture {
  watermark: string | null;
  floor?: string | null;
}

function now(): string {
  return new Date().toISOString();
}

function insertEvent(overrides: Partial<Record<string, string | null>> = {}): void {
  const row = {
    id: `evt-${Math.random().toString(36).slice(2, 10)}`,
    kind: 'schedule.task-failed-after-max-retries',
    severity: 'error',
    occurred_at: now(),
    agent_group_id: 'feed_intel',
    summary: 'Nightly digest task failed after max retries',
    detail_json: '{}',
    ...overrides,
  };
  getDb()
    .prepare(
      `INSERT INTO runtime_events (id, kind, severity, occurred_at, agent_group_id, summary, detail_json, created_at)
       VALUES (@id, @kind, @severity, @occurred_at, @agent_group_id, @summary, @detail_json, @created_at)`,
    )
    .run({ created_at: row.occurred_at, ...row });
}

function wireAdminChannel(): void {
  createMessagingGroup({
    id: 'mg-admin',
    channel_type: 'telegram',
    platform_id: 'telegram:-100777',
    name: 'Admin',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  createAgentGroup({
    id: 'admin_agent',
    name: 'Admin',
    folder: 'admin_agent',
    created_at: now(),
  });
  createSession({
    id: 'sess-admin',
    agent_group_id: 'admin_agent',
    messaging_group_id: null,
    thread_id: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
  createLogicalChannel({
    id: 'admin',
    name: 'Admin',
    kind: 'system',
    agent_group_id: 'admin_agent',
    created_at: now(),
  });
  createLogicalChannelBinding({
    id: 'lcb-admin',
    logical_channel_id: 'admin',
    channel_type: 'telegram',
    platform_id: 'telegram:-100777',
    thread_id: '12',
    role: 'primary',
    created_at: now(),
  });
}

function writeStateFile(raw: unknown): void {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, typeof raw === 'string' ? raw : JSON.stringify(raw));
}

function readStateFile(): PersistedWatermarkFixture {
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as PersistedWatermarkFixture;
}

function ackStoreDedupeKeys(): string[] {
  return (getDb().prepare('SELECT dedupe_key FROM runtime_event_acks').all() as Array<{ dedupe_key: string }>).map(
    (r) => r.dedupe_key,
  );
}

function ackStoreExpiresAt(dedupeKey: string): string | undefined {
  const row = getDb().prepare('SELECT expires_at FROM runtime_event_acks WHERE dedupe_key = ?').get(dedupeKey) as
    { expires_at: string } | undefined;
  return row?.expires_at;
}

async function tick(): Promise<void> {
  startOpsAlerts({ tickIntervalMs: NO_SECOND_TICK_MS });
  await new Promise((r) => setImmediate(r));
  await stopOpsAlerts();
}

function destinationRows(): Array<{ local_name: string; target_id: string }> {
  return getDb()
    .prepare(`SELECT local_name, target_id FROM agent_destinations WHERE agent_group_id = 'admin_agent'`)
    .all() as Array<{ local_name: string; target_id: string }>;
}

it('arms the first scan before a startup degraded event is emitted', async () => {
  wireAdminChannel();
  armOpsAlertsWatermark(new Date());
  insertEvent({
    kind: 'extension.service-start-failed',
    severity: 'warn',
    detail_json: JSON.stringify({ componentId: 'widget', service: 'Widget server', failurePolicy: 'degrade' }),
  });

  await tick();

  expect(mocks.writeOutboundDirect).toHaveBeenCalledOnce();
  expect(readStateFile().watermark).not.toBeNull();
});

it('does not push errors stored before the first start when there was no scan state', async () => {
  wireAdminChannel();
  const startedAt = new Date();
  insertEvent({ id: 'before-start', occurred_at: new Date(startedAt.getTime() - 30_000).toISOString() });
  armOpsAlertsWatermark(startedAt);

  await tick();
  expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();

  insertEvent({ id: 'after-start', occurred_at: new Date(startedAt.getTime() + 1_000).toISOString() });
  await tick();
  expect(mocks.writeOutboundDirect).toHaveBeenCalledOnce();
});

it('does not push errors stored before the first tick sets the watermark itself', async () => {
  wireAdminChannel();
  insertEvent({ id: 'before-first-tick', occurred_at: new Date(Date.now() - 30_000).toISOString() });

  await tick();
  await tick();

  expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
  expect(readStateFile().watermark).not.toBeNull();
});

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  initMigratedTestDb();
  mocks.resolveBackendSession.mockReset().mockReturnValue({
    session: { id: 'sess-admin', agent_group_id: 'admin_agent', messaging_group_id: null },
  });
  mocks.writeOutboundDirect.mockReset();
});

afterEach(async () => {
  await stopOpsAlerts();
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('ops alerts tick', () => {
  it.each([
    'recovered',
    'all-failed',
    'dispatch-only',
    'success-before-failure',
    'other-group',
    'other-tool',
    'later-failure',
    'truncated',
  ])('checks actual recovery before notifying: %s', async (scenario) => {
    wireAdminChannel();
    const start = Date.now() - 60_000;
    const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
    writeStateFile({ watermark: at(0) });
    for (let i = 1; i <= 3; i++) {
      insertEvent({
        id: `mcp-${i}`,
        kind: 'agent.mcp-tool-error',
        occurred_at: at(i),
        detail_json: JSON.stringify({ tool: 'chronicle_write', exceptionMessage: 'payload must be a JSON object' }),
      });
    }
    getDb().prepare("UPDATE runtime_events SET task_id = 'audit-task' WHERE kind = 'agent.mcp-tool-error'").run();
    insertEvent({
      id: 'outcome',
      kind: 'task.outcome',
      severity: 'info',
      occurred_at: at(10),
      agent_group_id: scenario === 'other-group' ? 'another-agent' : 'feed_intel',
      detail_json: JSON.stringify({
        seriesId: 'audit-task',
        empty: false,
        artifacts: [
          {
            type: 'mcp_tool_call',
            target: scenario === 'other-tool' ? 'mcp__nanoclaw__chronicle_query' : 'mcp__nanoclaw__chronicle_write',
            detail: scenario === 'all-failed' ? '3 calls' : '6 calls',
          },
        ],
      }),
    });
    getDb().prepare("UPDATE runtime_events SET task_id = 'audit-task' WHERE id = 'outcome'").run();
    if (!['all-failed', 'dispatch-only'].includes(scenario))
      insertEvent({
        id: 'success',
        kind: 'agent.mcp-tool-succeeded',
        severity: 'info',
        occurred_at: at(scenario === 'success-before-failure' ? 0 : 9),
        agent_group_id: scenario === 'other-group' ? 'another-agent' : 'feed_intel',
        detail_json: JSON.stringify({
          tool: scenario === 'other-tool' ? 'chronicle_query' : 'chronicle_write',
          durationMs: 1,
        }),
      });
    if (scenario === 'truncated')
      getDb()
        .prepare(
          `
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<20001)
        INSERT INTO runtime_events (id,kind,severity,occurred_at,agent_group_id,summary,detail_json,created_at)
        SELECT 'noise-'||x,'container.spawned','info',?,'feed_intel','spawn','{}',? FROM n
      `,
        )
        .run(at(11), at(11));
    if (scenario === 'later-failure')
      insertEvent({
        id: 'later',
        kind: 'agent.mcp-tool-error',
        occurred_at: at(20),
        detail_json: JSON.stringify({ tool: 'chronicle_write', exceptionMessage: 'payload must be a JSON object' }),
      });
    await tick();
    if (scenario === 'recovered') {
      expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
      expect(getPendingApprovalsByAction('ops_alert_silence')).toEqual([]);
      expect(ackStoreDedupeKeys()).toEqual([]);
    } else {
      expect(mocks.writeOutboundDirect).toHaveBeenCalledOnce();
      const text = JSON.parse(mocks.writeOutboundDirect.mock.calls[0]![2].content).text as string;
      expect(text).toContain('Pinejay 的一个工具总是被拒绝');
      expect(text).toContain(`连续失败 ${scenario === 'later-failure' ? 4 : 3} 次`);
      expect(text).not.toContain('agent.mcp-tool-error');
    }
    expect(readStateFile().watermark).toBe(at(scenario === 'later-failure' ? 20 : 3));
  });
  it('arms the watermark on the first tick and pushes nothing for pre-existing events', async () => {
    wireAdminChannel();
    insertEvent();

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(readStateFile().watermark).not.toBeNull();
  });

  it('pushes a new error to the admin binding and advances the watermark', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
    const [agentGroupId, sessionId, message] = mocks.writeOutboundDirect.mock.calls[0]!;
    expect(agentGroupId).toBe('admin_agent');
    expect(sessionId).toBe('sess-admin');
    expect(message).toMatchObject({
      kind: 'chat',
      channelType: 'telegram',
      platformId: 'telegram:-100777',
      threadId: '12',
    });
    const content = JSON.parse(message.content);
    expect(content.text).toContain('定时任务重试用完了');
    expect(content.text).not.toContain('schedule.task-failed-after-max-retries');

    const state = readStateFile();
    expect(state.watermark).toBe('2026-07-14T10:00:00.000Z');
    expect(ackStoreDedupeKeys()).toEqual(['schedule.task-failed-after-max-retries:feed_intel']);
  });

  it('leaves info-severity rows out of the scan', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ severity: 'info', kind: 'container.started', occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(readStateFile().watermark).toBe('2020-01-01T00:00:00.000Z');
  });

  it('suppresses a row whose issue is actively acked, via a real issue_acks row', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });
    const activeIssueKey = computeIssueKey({
      id: 'irrelevant-to-the-hash',
      kind: 'schedule.task-failed-after-max-retries',
      severity: 'error',
      occurred_at: '2020-01-01T00:00:00.000Z',
      created_at: '2020-01-01T00:00:00.000Z',
      agent_group_id: 'feed_intel',
      summary: 'irrelevant',
      detail_json: '{}',
    });
    setIssueAck(activeIssueKey, new Date(Date.now() + 60_000).toISOString(), '操作员静默 24 小时', now());

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(getPendingApprovalsByAction('ops_alert_silence')).toEqual([]);
    expect(readStateFile().watermark).toBe('2026-07-14T10:00:00.000Z');
  });

  it('creates the admin channel destination once across repeated alerts', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });
    await tick();

    expect(destinationRows()).toEqual([{ local_name: 'ops-alerts', target_id: 'mg-admin' }]);

    insertEvent({
      kind: 'container.exited',
      agent_group_id: 'talk_agent',
      occurred_at: '2026-07-14T11:00:00.000Z',
      summary: 'Container exited non-zero',
    });
    await tick();

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(2);
    expect(destinationRows()).toHaveLength(1);
  });

  it('keeps the old watermark when there is no admin binding to push to', async () => {
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(readStateFile().watermark).toBe('2020-01-01T00:00:00.000Z');
    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
  });

  it('keeps the old watermark when the admin binding points at an unknown messaging group', async () => {
    createAgentGroup({
      id: 'admin_agent',
      name: 'Admin',
      folder: 'admin_agent',
      created_at: now(),
    });
    createLogicalChannel({
      id: 'admin',
      name: 'Admin',
      kind: 'system',
      agent_group_id: 'admin_agent',
      created_at: now(),
    });
    createLogicalChannelBinding({
      id: 'lcb-admin',
      logical_channel_id: 'admin',
      channel_type: 'telegram',
      platform_id: 'telegram:-100999',
      thread_id: null,
      role: 'primary',
      created_at: now(),
    });
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(readStateFile().watermark).toBe('2020-01-01T00:00:00.000Z');
  });

  it('does not throw when the runtime_events read fails', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    getDb().exec('DROP TABLE runtime_events');

    await expect(tick()).resolves.toBeUndefined();
    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
  });

  it('ignores a second start so one process cannot double-schedule the tick', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    startOpsAlerts({ tickIntervalMs: NO_SECOND_TICK_MS });
    startOpsAlerts({ tickIntervalMs: NO_SECOND_TICK_MS });
    await new Promise((r) => setImmediate(r));
    await stopOpsAlerts();

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
  });
});

const FAILED_TASK_KIND = 'schedule.task-failed-after-max-retries';
const issueKeyOf = (kind: string, agentGroupId: string) =>
  computeIssueKey({
    id: 'irrelevant-to-the-hash',
    kind,
    severity: 'error',
    occurred_at: '2020-01-01T00:00:00.000Z',
    created_at: '2020-01-01T00:00:00.000Z',
    agent_group_id: agentGroupId,
    summary: 'irrelevant',
    detail_json: '{}',
  });

function sentMessage(index = 0) {
  return JSON.parse(mocks.writeOutboundDirect.mock.calls[index]![2].content) as {
    text: string;
    inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
  };
}

describe('ops alerts silence button', () => {
  it('sends one message with the text, the view link and a silence button for the one problem', async () => {
    opsAlertsHost.set({
      ...hostInstall,
      dataDir: TEST_DIR,
      runtimeBoard: { ...hostInstall.runtimeBoard, publicOrigin: 'https://panel.test' },
    });
    try {
      wireAdminChannel();
      writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
      insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

      await tick();

      expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
      const approvals = getPendingApprovalsByAction('ops_alert_silence');
      expect(approvals).toHaveLength(1);
      expect(JSON.parse(approvals[0]!.payload)).toMatchObject({
        issueKeys: [issueKeyOf(FAILED_TASK_KIND, 'feed_intel')],
      });
      const [row] = sentMessage().inline_keyboard;
      expect(row).toEqual([
        { text: '查看问题', url: expect.stringContaining('https://panel.test/runtime/problems?issue=') },
        { text: '静音 6 小时', callback_data: silenceCallbackData(approvals[0]!.approval_id) },
      ]);
      expect(Buffer.byteLength(row![1]!.callback_data!, 'utf8')).toBeLessThanOrEqual(64);
    } finally {
      opsAlertsHost.set({ ...hostInstall, dataDir: TEST_DIR });
    }
  });

  it('leaves out the view button when the panel has no public address', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(sentMessage().inline_keyboard[0]!.map((button) => button.text)).toEqual(['静音 6 小时']);
  });

  it('posts nothing when nothing was alerted this tick', async () => {
    wireAdminChannel();
    insertEvent();

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(getPendingApprovalsByAction('ops_alert_silence')).toEqual([]);
  });

  it('keeps no approval row and the old watermark when the message cannot be queued', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });
    mocks.writeOutboundDirect.mockImplementationOnce(() => {
      throw new Error('outbox unavailable');
    });

    await tick();

    expect(getPendingApprovalsByAction('ops_alert_silence')).toEqual([]);
    expect(readStateFile().watermark).toBe('2020-01-01T00:00:00.000Z');
    expect(ackStoreDedupeKeys()).toEqual([]);
  });

  it('silences every problem folded into one alert line, not only the latest one', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    const failure = (componentId: string, hook: string, occurredAt: string) => ({
      id: `evt-${componentId}`,
      kind: 'extension.handler-failed',
      severity: 'error',
      occurred_at: occurredAt,
      created_at: occurredAt,
      agent_group_id: 'group-a',
      summary: `${componentId} ${hook} failed`,
      detail_json: JSON.stringify({ componentId, hook }),
    });
    const email = failure('module:email-digest', 'schedule', '2026-07-14T10:00:01.000Z');
    const learning = failure('module:learning', 'delivery', '2026-07-14T10:00:02.000Z');
    insertEvent(email);
    insertEvent(learning);

    await tick();

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
    const [approval] = getPendingApprovalsByAction('ops_alert_silence');
    const keys = JSON.parse(approval!.payload).issueKeys as string[];
    expect(new Set(keys)).toEqual(new Set([computeIssueKey(email), computeIssueKey(learning)]));
    expect(keys).toHaveLength(2);
  });

  it('sends several problems as one message and silences exactly those problems with one tap', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    insertEvent({ kind: 'custom.kind-a', agent_group_id: 'group-a', occurred_at: '2026-07-14T10:00:01.000Z' });
    insertEvent({ kind: 'container.exited', agent_group_id: 'group-b', occurred_at: '2026-07-14T10:00:02.000Z' });
    insertEvent({
      kind: 'routing.dropped',
      severity: 'warn',
      agent_group_id: 'group-d',
      occurred_at: '2026-07-14T10:00:03.000Z',
    });

    await tick();

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
    const message = sentMessage();
    expect(message.text).toContain('有 2 个问题要处理');
    expect(message.inline_keyboard[0]!.map((button) => button.text)).toEqual(['全部静音 6 小时']);
    const [approval] = getPendingApprovalsByAction('ops_alert_silence');
    const expectedKeys = [issueKeyOf('custom.kind-a', 'group-a'), issueKeyOf('container.exited', 'group-b')];
    expect(new Set(JSON.parse(approval!.payload).issueKeys)).toEqual(new Set(expectedKeys));

    const toasts: string[] = [];
    const edits: unknown[] = [];
    const tap = (data: string, userId = 'telegram:1') =>
      handleSilenceCallback({
        callback: {
          id: 'cb',
          from: { id: 1 },
          data,
          message: {
            message_id: 7,
            chat: { id: -100777 },
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '查看问题', url: 'https://panel.test/x' } as never,
                  { text: '全部静音 6 小时', callback_data: data },
                ],
              ],
            },
          },
        },
        senderUserId: userId,
        now: () => now(),
        editMessageReplyMarkup: async (args: unknown) => void edits.push(args),
        answerCallbackQuery: async () => undefined,
        authorize: async () => ({ senderUserId: userId, isDm: false, platformId: 'telegram:-100777' }),
        isInstallOwner: () => true,
        toast: async (text: string) => void toasts.push(text),
        replaceKeyboard: async () => undefined,
      });

    await tap(message.inline_keyboard[0]![0]!.callback_data!, 'telegram:2');
    expect(toasts).toEqual(['只有管理员可以静音告警。']);
    expect(getAllIssueAcks()).toEqual([]);
    expect(getPendingApprovalsByAction('ops_alert_silence')).toHaveLength(1);
    expect(edits).toEqual([]);

    createUser({ id: 'telegram:1', kind: 'telegram', display_name: null, created_at: now() });
    grantRole({
      user_id: 'telegram:1',
      role: 'admin',
      agent_group_id: 'admin_agent',
      granted_by: null,
      granted_at: now(),
    });
    toasts.length = 0;
    await tap(message.inline_keyboard[0]![0]!.callback_data!);

    expect(
      getAllIssueAcks()
        .map((ack) => ack.issue_key)
        .sort(),
    ).toEqual([...expectedKeys].sort());
    for (const ack of getAllIssueAcks()) {
      const hours = (Date.parse(ack.until) - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(5.9);
      expect(hours).toBeLessThanOrEqual(6);
    }
    expect(getPendingApprovalsByAction('ops_alert_silence')).toEqual([]);
    expect(toasts).toEqual(['已静音 6 小时。']);
    expect(edits).toEqual([
      {
        chat_id: -100777,
        message_id: 7,
        reply_markup: { inline_keyboard: [[{ text: '查看问题', url: 'https://panel.test/x' }]] },
      },
    ]);

    await tap(message.inline_keyboard[0]![0]!.callback_data!);
    expect(toasts.at(-1)).toBe('这条告警已失效。');
    expect(getAllIssueAcks()).toHaveLength(2);
  });

  it('lists at most eight problems and silences only those', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    for (let i = 0; i < 10; i++)
      insertEvent({
        kind: `custom.kind-${i}`,
        agent_group_id: `group-${i}`,
        occurred_at: `2026-07-14T10:00:0${i}.000Z`,
      });

    await tick();

    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
    expect(sentMessage().text).toContain('另有 2 个问题在问题页');
    const [approval] = getPendingApprovalsByAction('ops_alert_silence');
    expect(JSON.parse(approval!.payload).issueKeys).toHaveLength(8);
    expect(ackStoreDedupeKeys()).toHaveLength(8);
  });

  it('holds a problem back until it repeats, without spending its cooldown, and then pushes it', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: '2020-01-01T00:00:00.000Z' } satisfies PersistedWatermarkFixture);
    const rejected = (id: string, at: string) =>
      insertEvent({
        id,
        kind: 'agent.mcp-tool-error',
        occurred_at: at,
        detail_json: JSON.stringify({ tool: 'chronicle_write', exceptionMessage: 'payload must be a JSON object' }),
      });
    const base = Date.now() - 600_000;
    rejected('m1', new Date(base).toISOString());
    await tick();
    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(ackStoreDedupeKeys()).toEqual([]);

    rejected('m2', new Date(base + 1000).toISOString());
    rejected('m3', new Date(base + 2000).toISOString());
    await tick();
    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(1);
    expect(sentMessage().text).toContain('连续失败 3 次');
  });
});

describe('ops alerts state file', () => {
  it('re-arms from scratch when the state file is missing', async () => {
    wireAdminChannel();
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(ackStoreDedupeKeys()).toEqual([]);
  });

  it('re-arms rather than crashing when the state file is corrupt', async () => {
    wireAdminChannel();
    writeStateFile('{ this is not json');
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    expect(readStateFile().watermark).not.toBe(null);
  });

  it('discards a wrong-typed watermark instead of scanning against it', async () => {
    wireAdminChannel();
    writeStateFile({ watermark: 12345, lastSent: 'nope' });
    insertEvent({ occurred_at: '2026-07-14T10:00:00.000Z' });

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    const state = readStateFile();
    expect(typeof state.watermark).toBe('string');
    expect(ackStoreDedupeKeys()).toEqual([]);
  });

  it('honors a pre-existing AckStore cooldown across a restart', async () => {
    wireAdminChannel();
    const stampedAt = new Date(Date.now() - 60_000);
    const eventAt = new Date(Date.now() - 30_000).toISOString();
    writeStateFile({
      watermark: new Date(Date.now() - 120_000).toISOString(),
    } satisfies PersistedWatermarkFixture);
    makeAckStore(getDb()).markEmitted('schedule.task-failed-after-max-retries:feed_intel', stampedAt, 6 * 3600 * 1000);
    insertEvent({ occurred_at: eventAt });

    await tick();

    expect(mocks.writeOutboundDirect).not.toHaveBeenCalled();
    const state = readStateFile();
    expect(state.watermark).toBe(eventAt);
    expect(ackStoreExpiresAt('schedule.task-failed-after-max-retries:feed_intel')).toBe(
      new Date(stampedAt.getTime() + 6 * 3600 * 1000).toISOString(),
    );
  });
});

describe('ops alerts late-stored events', () => {
  it('pushes an event that happened before the last scan but was stored after it, exactly once', async () => {
    wireAdminChannel();
    const lastScan = new Date(Date.now() - 60_000).toISOString();
    writeStateFile({ watermark: lastScan });
    insertEvent({
      id: 'late-container-error',
      occurred_at: new Date(Date.now() - 90_000).toISOString(),
      created_at: new Date(Date.now() - 10_000).toISOString(),
    });

    await tick();
    expect(mocks.writeOutboundDirect).toHaveBeenCalledOnce();

    getDb().prepare('DELETE FROM runtime_event_acks').run();
    await tick();
    await tick();
    expect(mocks.writeOutboundDirect).toHaveBeenCalledOnce();
  });

  it('pushes an event stored in the same instant as the last scanned one, without repeating that one', async () => {
    wireAdminChannel();
    const storedAt = new Date(Date.now() - 30_000).toISOString();
    writeStateFile({ watermark: new Date(Date.now() - 60_000).toISOString() });
    insertEvent({ id: 'first', occurred_at: storedAt });
    await tick();
    expect(mocks.writeOutboundDirect).toHaveBeenCalledOnce();
    expect(readStateFile().watermark).toBe(storedAt);

    getDb().prepare('DELETE FROM runtime_event_acks').run();
    insertEvent({ id: 'second', occurred_at: storedAt, kind: 'agent.container-crashed', agent_group_id: 'other' });
    await tick();
    expect(mocks.writeOutboundDirect).toHaveBeenCalledTimes(2);
    const second = JSON.parse(mocks.writeOutboundDirect.mock.calls[1]![2].content).text as string;
    expect(second).not.toContain('定时任务重试用完了');
  });
});
