import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertReadable } from '../../shared/notifications/readability.js';
import { closeDb } from '../../shared/db/connection.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { ensureSchema, openInboundDbRaw } from '../../shared/db/session-db.js';
import type { Session } from '../../shared/types.js';
import {
  buildCronFailureReceipt,
  classifyCronFailure,
  taskDisplayName,
  notifyCronTaskFailure,
  type NotifyCronTaskFailureDeps,
} from './failure-notify.js';
import { insertTask } from './db.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const session: Session = {
  id: 'sess-cron-failure-notify',
  agent_group_id: 'feed_agent',
  messaging_group_id: null,
  thread_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-07-01T00:00:00.000Z',
};

let tmpDir: string;
let dbPath: string;
let db: ReturnType<typeof openInboundDbRaw>;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nanoclaw-cron-failure-notify-'));
  dbPath = join(tmpDir, 'inbound.db');
  ensureSchema(dbPath, 'inbound');
  db = openInboundDbRaw(dbPath);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('default sdk-error lookup (production path)', () => {
  beforeEach(() => {
    initMigratedTestDb();
  });
  afterEach(() => closeDb());

  function seedSdkError(occurredAt: string): void {
    recordRuntimeEvent({
      severity: 'error',
      sessionId: session.id,
      occurredAt,
      summary: 'provider 429',
      detail: { kind: 'agent.sdk-error', classification: 'rate-limit', rawMessage: '429' },
    });
  }

  function receiptFor(): string | null {
    const outbound: string[] = [];
    insertTask(db, {
      id: 'task-stale-sdk',
      processAfter: '2026-07-01T00:00:00.000Z',
      recurrence: null,
      platformId: 'p1',
      channelType: 'telegram',
      threadId: 't1',
      content: JSON.stringify({ prompt: '跑一次日报' }),
    });
    const row = db.prepare('SELECT id FROM messages_in WHERE series_id = ?').get('task-stale-sdk') as
      { id: string } | undefined;
    notifyCronTaskFailure(
      db,
      session,
      { messageId: row!.id, reason: 'claim-stuck', tries: 3 },
      { writeOutbound: (_g, _s, msg) => outbound.push(JSON.parse(msg.content).text) },
    );
    return outbound[0] ?? null;
  }

  it('ignores an sdk-error from weeks ago and reports the real host reason', () => {
    seedSdkError('2026-06-01T00:00:00.000Z');
    expect(receiptFor()).toContain('执行超时');
  });

  it('still uses a fresh sdk-error to explain the failure', () => {
    seedSdkError(new Date(Date.now() - 60_000).toISOString());
    expect(receiptFor()).toContain('限流');
  });
});

describe('classifyCronFailure', () => {
  it('maps a claim-stuck reason to timeout', () => {
    expect(classifyCronFailure({ reason: 'claim-stuck' })).toBe('timeout');
  });

  it('maps absolute-ceiling to timeout', () => {
    expect(classifyCronFailure({ reason: 'absolute-ceiling' })).toBe('timeout');
  });

  it('falls back to generic for turn-crashed with no sdk-error signal', () => {
    expect(classifyCronFailure({ reason: 'turn-crashed' })).toBe('generic');
  });

  it('falls back to generic for container-not-running', () => {
    expect(classifyCronFailure({ reason: 'container not running' })).toBe('generic');
  });

  it('prefers the sdk-error classification over the reason string for rate-limit', () => {
    expect(classifyCronFailure({ reason: 'claim-stuck', sdkErrorClassification: 'rate-limit' })).toBe('rate-limit');
  });

  it('treats a quota classification as rate-limit', () => {
    expect(classifyCronFailure({ reason: 'turn-crashed', sdkErrorClassification: 'quota' })).toBe('rate-limit');
  });

  it('prefers the sdk-error classification over the reason string for auth', () => {
    expect(classifyCronFailure({ reason: 'absolute-ceiling', sdkErrorClassification: 'auth' })).toBe('auth');
  });

  it('ignores an unrecognized sdk-error classification and falls back to the reason', () => {
    expect(classifyCronFailure({ reason: 'claim-stuck', sdkErrorClassification: 'network' })).toBe('timeout');
  });
});

describe('buildCronFailureReceipt', () => {
  it('names the task, the reason and what happens next', () => {
    const recurring = buildCronFailureReceipt({
      category: 'timeout',
      tries: 3,
      taskName: '每日天气早报',
      recurring: true,
    });
    expect(recurring.text).toBe(
      '定时任务“每日天气早报”没有完成\n执行超时，已重试 3 次。下次会按计划再运行，不用处理。',
    );
    const once = buildCronFailureReceipt({ category: 'generic', tries: 5, taskName: '提醒我交报告', recurring: false });
    expect(once.text).toBe('定时任务“提醒我交报告”没有完成\n执行时出了问题，已重试 5 次。这个任务不会再自动运行。');
    expect(once.inline_keyboard).toEqual([]);
    expect(once.reading_rich_html.startsWith('<b>定时任务“提醒我交报告”没有完成</b><br>')).toBe(true);
  });

  it('does not say nothing needs doing when the login has to be renewed', () => {
    const { text } = buildCronFailureReceipt({ category: 'auth', tries: 2, taskName: '日报', recurring: true });
    expect(text).toContain('重新登录');
    expect(text).not.toContain('不用处理');
  });

  it('reads as plain words for every reason', () => {
    for (const category of ['rate-limit', 'timeout', 'auth', 'generic'] as const)
      for (const recurring of [true, false])
        assertReadable(buildCronFailureReceipt({ category, tries: 3, taskName: '每日天气早报', recurring }).text, {
          maxLength: 120,
        });
  });
});

describe('taskDisplayName', () => {
  it('prefers a name, falls back to the start of the prompt and never shows an internal kind', () => {
    expect(taskDisplayName({ name: '每日天气早报', prompt: '查询天气' })).toBe('每日天气早报');
    expect(taskDisplayName({ prompt: '把今天收到的邮件整理成摘要，按重要程度排序，再发给我' })).toBe(
      '把今天收到的邮件整理成摘要，按重要程度排',
    );
    expect(taskDisplayName({ kind: 'email_digest' } as never)).toBe('后台任务');
  });
});

describe('notifyCronTaskFailure', () => {
  function insertTaskRow(opts: {
    id: string;
    platformId?: string | null;
    channelType?: string | null;
    threadId?: string | null;
    prompt?: string;
  }): void {
    insertTask(db, {
      id: opts.id,
      processAfter: '2026-07-01T09:00:00.000Z',
      recurrence: null,
      platformId: opts.platformId === undefined ? 'telegram-chat-1' : opts.platformId,
      channelType: opts.channelType === undefined ? 'telegram' : opts.channelType,
      threadId: opts.threadId === undefined ? null : opts.threadId,
      content: JSON.stringify({ prompt: opts.prompt ?? 'run the morning briefing' }),
    });
  }

  it('delivers a receipt for a failed task with its own routing', () => {
    insertTaskRow({ id: 'task-1' });
    const calls: unknown[] = [];
    notifyCronTaskFailure(
      db,
      session,
      { messageId: 'task-1', reason: 'claim-stuck', tries: 5 },
      {
        writeOutbound: (agentGroupId, sessionId, message) => {
          calls.push({ agentGroupId, sessionId, message });
        },
        getRecentSdkErrorClassification: () => null,
      },
    );

    expect(calls).toHaveLength(1);
    const call = calls[0] as {
      agentGroupId: string;
      sessionId: string;
      message: { platformId: string; channelType: string; content: string };
    };
    expect(call.agentGroupId).toBe(session.agent_group_id);
    expect(call.sessionId).toBe(session.id);
    expect(call.message.platformId).toBe('telegram-chat-1');
    expect(call.message.channelType).toBe('telegram');
    const content = JSON.parse(call.message.content) as { text: string };
    expect(content.text).toContain('定时任务“run the morning brie”没有完成');
    expect(content.text).toContain('执行超时，已重试 5 次。这个任务不会再自动运行。');
  });

  it('falls back to session_routing when the task row has no explicit destination', () => {
    insertTaskRow({ id: 'task-2', platformId: null, channelType: null, threadId: null });
    db.prepare(
      `INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, 'slack', 'slack-chan-9', 'thread-9')`,
    ).run();

    const calls: unknown[] = [];
    notifyCronTaskFailure(
      db,
      session,
      { messageId: 'task-2', reason: 'turn-crashed', tries: 5 },
      { writeOutbound: (_a, _s, m) => calls.push(m), getRecentSdkErrorClassification: () => null },
    );

    expect(calls).toHaveLength(1);
    const message = calls[0] as { platformId: string; channelType: string; threadId: string };
    expect(message.platformId).toBe('slack-chan-9');
    expect(message.channelType).toBe('slack');
    expect(message.threadId).toBe('thread-9');
  });

  it('does not deliver when no destination is resolvable anywhere, but records a visible runtime event', () => {
    insertTaskRow({ id: 'task-3', platformId: null, channelType: null, threadId: null });
    const calls: unknown[] = [];
    const events: Array<Parameters<NonNullable<NotifyCronTaskFailureDeps['recordRuntimeEvent']>>[0]> = [];
    notifyCronTaskFailure(
      db,
      session,
      { messageId: 'task-3', reason: 'turn-crashed', tries: 5 },
      {
        writeOutbound: (_a, _s, m) => calls.push(m),
        getRecentSdkErrorClassification: () => null,
        recordRuntimeEvent: (event) => {
          events.push(event);
          return 'evt-1';
        },
      },
    );
    expect(calls).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      severity: 'warn',
      sessionId: session.id,
      detail: {
        kind: 'schedule.failure-receipt-undeliverable',
        messageId: 'task-3',
        failureReason: 'turn-crashed',
        receiptError: 'no-resolvable-destination',
        tries: 5,
      },
    });
  });

  it('skips non-task kind rows entirely', () => {
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES ('chat-1', 2, 'chat', '2026-07-01T00:00:00.000Z', 'failed', 'telegram-chat-1', 'telegram', NULL, '{"text":"hi"}')`,
    ).run();

    const calls: unknown[] = [];
    notifyCronTaskFailure(
      db,
      session,
      { messageId: 'chat-1', reason: 'claim-stuck', tries: 5 },
      { writeOutbound: (_a, _s, m) => calls.push(m), getRecentSdkErrorClassification: () => null },
    );
    expect(calls).toHaveLength(0);
  });

  it('uses the injected sdk-error classification to pick the rate-limit category', () => {
    insertTaskRow({ id: 'task-4' });
    const calls: unknown[] = [];
    notifyCronTaskFailure(
      db,
      session,
      { messageId: 'task-4', reason: 'claim-stuck', tries: 2 },
      {
        writeOutbound: (_a, _s, m) => calls.push(m),
        getRecentSdkErrorClassification: () => 'rate-limit',
      },
    );
    const message = calls[0] as { content: string };
    const content = JSON.parse(message.content) as { text: string };
    expect(content.text).toContain('模型服务暂时限流');
  });

  it('does nothing when the message row does not exist', () => {
    const calls: unknown[] = [];
    notifyCronTaskFailure(
      db,
      session,
      { messageId: 'does-not-exist', reason: 'claim-stuck', tries: 5 },
      { writeOutbound: (_a, _s, m) => calls.push(m), getRecentSdkErrorClassification: () => null },
    );
    expect(calls).toHaveLength(0);
  });
});
