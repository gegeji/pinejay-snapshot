import fs from 'fs';
import path from 'path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const inboundOpenFailures = vi.hoisted(() => ({ remaining: 0 }));

const fixtureRoot = vi.hoisted(() => '/tmp/nanoclaw-audit-scheduling-actions');
vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    get DATA_DIR() {
      return fixtureRoot;
    },
  };
});

vi.mock('../../core/session/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/session/session-manager.js')>();
  return {
    ...actual,
    openInboundDb: (...args: Parameters<typeof actual.openInboundDb>) => {
      if (inboundOpenFailures.remaining > 0) {
        inboundOpenFailures.remaining -= 1;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return actual.openInboundDb(...args);
    },
  };
});

import { createAgentGroup } from '../../shared/db/agent-groups.js';
import { closeDb, getDb } from '../../shared/db/connection.js';
import { createLogicalChannel, createLogicalChannelBinding } from '../../shared/db/logical-channels.js';
import { createMessagingGroup } from '../../shared/db/messaging-groups.js';
import { createSession } from '../../shared/db/sessions.js';
import * as auditEvents from '../../shared/db/audit-events.js';
import { ensureSchema, openInboundDbRaw } from '../../shared/db/session-db.js';
import type { DeliveryActionContext } from '../../shared/contracts/delivery-action.js';
import type { Session } from '../../shared/types.js';
import {
  handleCancelTask,
  handlePauseTask,
  handleResumeTask,
  handleScheduleTask,
  handleUpdateTask,
} from './actions.js';
import { insertTask } from '../../core/scheduling/db.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { schedulingHost } from './host-context.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const capabilities = createHostCapabilities();
schedulingHost.set({ agent: capabilities.agent, sessions: capabilities.sessions, timezone: hostInstall.timezone });

const TEST_DIR = fixtureRoot;
const session: Session = {
  id: 'sess-scheduling-audit-tests',
  agent_group_id: 'feed_agent',
  messaging_group_id: null,
  thread_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-05-08T00:00:00.000Z',
};
const context: DeliveryActionContext = { messageId: 'out-msg-scheduling-action' };
const NOTIFICATION_SESSION_DIR = path.join(TEST_DIR, 'v2-sessions', session.agent_group_id, session.id);
const NOTIFICATION_DB_PATH = path.join(NOTIFICATION_SESSION_DIR, 'inbound.db');
const DB_PATH = NOTIFICATION_DB_PATH;

function insertPendingTask(inDb: ReturnType<typeof openInboundDbRaw>, id: string): void {
  insertTask(inDb, {
    id,
    processAfter: '2026-05-09T00:00:00.000Z',
    recurrence: null,
    platformId: null,
    channelType: null,
    threadId: null,
    content: JSON.stringify({ prompt: 'run me' }),
  });
}

function taskPrompt(inDb: ReturnType<typeof openInboundDbRaw>, id: string): string | undefined {
  const row = inDb.prepare('SELECT content FROM messages_in WHERE id = ?').get(id) as { content: string } | undefined;
  if (!row) return undefined;
  return (JSON.parse(row.content) as { prompt?: string }).prompt;
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  if (fs.existsSync(NOTIFICATION_SESSION_DIR)) fs.rmSync(NOTIFICATION_SESSION_DIR, { recursive: true });
  fs.mkdirSync(NOTIFICATION_SESSION_DIR, { recursive: true });
  initMigratedTestDb();
  ensureSchema(DB_PATH, 'inbound');
  ensureSchema(NOTIFICATION_DB_PATH, 'inbound');
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  if (fs.existsSync(NOTIFICATION_SESSION_DIR)) fs.rmSync(NOTIFICATION_SESSION_DIR, { recursive: true });
});

describe('scheduling action audit', () => {
  it('audits schedule_task success', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleScheduleTask(
      {
        taskId: 'task-audit',
        prompt: 'run audit',
        script: null,
        processAfter: '2026-05-09T00:00:00.000Z',
      },
      session,
    );
    inDb.close();

    const events = auditEvents.getAuditEvents({ limit: 10 });
    expect(events.map((e) => e.status)).toEqual(['succeeded', 'requested']);
    expect(events[0]).toMatchObject({
      actor_kind: 'agent',
      actor_id: 'feed_agent',
      action: 'schedule_task',
      target_kind: 'task',
      target_id: 'task-audit',
      session_id: 'sess-scheduling-audit-tests',
    });
  });

  it('correlates schedule_task requested and final audit rows to the delivery context', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleScheduleTask(
      {
        taskId: 'task-correlated',
        prompt: 'run audit',
        script: null,
        processAfter: '2026-05-09T00:00:00.000Z',
      },
      session,
      context,
    );
    inDb.close();

    const events = auditEvents.getAuditEvents({ limit: 10 });
    expect(events.map((e) => e.status)).toEqual(['succeeded', 'requested']);
    expect(events.map((e) => e.operation_id)).toEqual([context.messageId, context.messageId]);
    expect(events.map((e) => e.causation_id)).toEqual([context.messageId, context.messageId]);
  });

  it('replays schedule_task without duplicate insert and keeps context-correlated audit success', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    const content = {
      taskId: 'task-schedule-replay',
      prompt: 'run audit',
      script: null,
      processAfter: '2026-05-09T00:00:00.000Z',
      recurrence: '0 9 * * *',
    };

    await handleScheduleTask(content, session, context);
    await expect(handleScheduleTask(content, session, context)).resolves.toBeUndefined();

    const count = inDb
      .prepare("SELECT count(*) AS count FROM messages_in WHERE id = ? AND kind = 'task'")
      .get('task-schedule-replay') as { count: number };
    inDb.close();

    expect(count.count).toBe(1);
    const events = auditEvents.getAuditEvents({ limit: 10 });
    const finalEvents = events.filter((e) => e.status !== 'requested');
    expect(finalEvents.map((e) => e.status)).toEqual(['succeeded', 'succeeded']);
    expect(finalEvents.map((e) => e.operation_id)).toEqual([context.messageId, context.messageId]);
    expect(finalEvents.map((e) => e.causation_id)).toEqual([context.messageId, context.messageId]);
    expect(finalEvents.map((e) => e.status)).not.toContain('failed');
    expect(finalEvents.map((e) => e.status)).not.toContain('rejected');
    expect(JSON.parse(finalEvents[0].metadata_json)).toMatchObject({
      replay: true,
      processAfter: '2026-05-09T00:00:00.000Z',
      recurrence: '0 9 * * *',
    });
  });

  it('retries the insert after a failed attempt instead of treating the failure as the outcome', async () => {
    const retryContext: DeliveryActionContext = { messageId: 'out-msg-transient-failure' };
    const content = {
      taskId: 'task-transient-failure',
      prompt: 'run me',
      script: null,
      processAfter: '2026-05-09T00:00:00.000Z',
    };

    inboundOpenFailures.remaining = 1;
    const brokenDb = openInboundDbRaw(DB_PATH);
    await expect(handleScheduleTask(content, session, retryContext)).rejects.toThrow('SQLITE_BUSY');
    brokenDb.close();
    expect(
      auditEvents
        .getAuditEvents({ operationId: retryContext.messageId, limit: 10 })
        .filter((e) => e.status !== 'requested')
        .map((e) => e.status),
    ).toEqual(['failed']);

    const inDb = openInboundDbRaw(DB_PATH);
    await handleScheduleTask(content, session, retryContext);
    const row = inDb.prepare('SELECT id FROM messages_in WHERE id = ?').get('task-transient-failure');
    inDb.close();
    expect(row).toMatchObject({ id: 'task-transient-failure' });
    expect(
      auditEvents
        .getAuditEvents({ operationId: retryContext.messageId, limit: 10 })
        .filter((e) => e.status !== 'requested')
        .map((e) => e.status),
    ).toContain('succeeded');
  });

  it('rejects independent schedule_task when the task id already exists without operation evidence', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-schedule-conflict');

    await handleScheduleTask(
      {
        taskId: 'task-schedule-conflict',
        prompt: 'different schedule',
        script: null,
        processAfter: '2026-05-10T00:00:00.000Z',
      },
      session,
      { messageId: 'out-msg-schedule-conflict' },
    );
    inDb.close();

    const [event] = auditEvents
      .getAuditEvents({ operationId: 'out-msg-schedule-conflict', limit: 10 })
      .filter((e) => e.status !== 'requested');
    expect(event).toMatchObject({
      action: 'schedule_task',
      status: 'rejected',
      target_id: 'task-schedule-conflict',
    });
    expect(JSON.parse(event.metadata_json)).toMatchObject({ conflict: 'task_id_exists' });
  });

  it('throws when final schedule_task audit fails after mutation so delivery can retry', async () => {
    const actualRecordAuditEvent = auditEvents.recordAuditEvent;
    const spy = vi.spyOn(auditEvents, 'recordAuditEvent');
    spy
      .mockImplementationOnce((input) => actualRecordAuditEvent(input))
      .mockImplementationOnce(() => {
        throw new Error('central audit unavailable');
      });

    const inDb = openInboundDbRaw(DB_PATH);
    await expect(
      handleScheduleTask(
        {
          taskId: 'task-final-audit-fails',
          prompt: 'run audit',
          script: null,
          processAfter: '2026-05-09T00:00:00.000Z',
        },
        session,
      ),
    ).rejects.toThrow('central audit unavailable');

    const row = inDb.prepare('SELECT id FROM messages_in WHERE id = ?').get('task-final-audit-fails');
    inDb.close();
    expect(row).toMatchObject({ id: 'task-final-audit-fails' });
    expect(auditEvents.getAuditEvents({ limit: 10 }).map((e) => e.status)).toEqual(['requested']);
  });

  it('does not let an old update_task replay with only requested audit override a later update', async () => {
    const actualRecordAuditEvent = auditEvents.recordAuditEvent;
    const spy = vi.spyOn(auditEvents, 'recordAuditEvent');
    spy
      .mockImplementationOnce((input) => actualRecordAuditEvent(input))
      .mockImplementationOnce(() => {
        throw new Error('central audit unavailable');
      });

    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-update-requested-only');
    await expect(
      handleUpdateTask({ taskId: 'task-update-requested-only', prompt: 'old value' }, session, {
        messageId: 'out-msg-update-requested-only',
      }),
    ).rejects.toThrow('central audit unavailable');
    spy.mockRestore();

    await handleUpdateTask({ taskId: 'task-update-requested-only', prompt: 'new value' }, session, {
      messageId: 'out-msg-update-new-after-failed-final',
    });
    await handleUpdateTask({ taskId: 'task-update-requested-only', prompt: 'old value' }, session, {
      messageId: 'out-msg-update-requested-only',
    });

    expect(taskPrompt(inDb, 'task-update-requested-only')).toBe('new value');
    inDb.close();

    const oldUpdateFinals = auditEvents
      .getAuditEvents({ operationId: 'out-msg-update-requested-only', limit: 10 })
      .filter((e) => e.status !== 'requested');
    expect(oldUpdateFinals[0]).toMatchObject({ action: 'update_task', status: 'failed' });
    expect(JSON.parse(oldUpdateFinals[0].metadata_json)).toMatchObject({
      replay: true,
      touched: 0,
      unresolved_prior_audit: true,
    });
  });

  it('throws and prevents schedule_task mutation when requested audit fails', async () => {
    vi.spyOn(auditEvents, 'recordAuditEvent').mockImplementationOnce(() => {
      throw new Error('central audit unavailable');
    });

    const inDb = openInboundDbRaw(DB_PATH);
    await expect(
      handleScheduleTask(
        {
          taskId: 'task-requested-audit-fails',
          prompt: 'run audit',
          script: null,
          processAfter: '2026-05-09T00:00:00.000Z',
        },
        session,
      ),
    ).rejects.toThrow('central audit unavailable');

    const row = inDb.prepare('SELECT id FROM messages_in WHERE id = ?').get('task-requested-audit-fails');
    inDb.close();
    expect(row).toBeUndefined();
  });

  it('audits cancel_task requested then succeeded with touched metadata', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertTask(inDb, {
      id: 'task-cancel-audit',
      processAfter: '2026-05-09T00:00:00.000Z',
      recurrence: null,
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'cancel me' }),
    });
    await handleCancelTask({ taskId: 'task-cancel-audit' }, session);
    inDb.close();

    const events = auditEvents.getAuditEvents({ limit: 10 });
    expect(events.map((e) => e.status)).toEqual(['succeeded', 'requested']);
    expect(JSON.parse(events[0].metadata_json)).toMatchObject({ touched: 1 });
  });

  it('replays cancel_task without recording rejected for the same delivery operation', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-cancel-replay');
    inDb.prepare("UPDATE messages_in SET recurrence = '0 9 * * *' WHERE id = ?").run('task-cancel-replay');

    await handleCancelTask({ taskId: 'task-cancel-replay' }, session, context);
    await handleCancelTask({ taskId: 'task-cancel-replay' }, session, context);

    const row = inDb.prepare('SELECT status, recurrence FROM messages_in WHERE id = ?').get('task-cancel-replay') as {
      status: string;
      recurrence: string | null;
    };
    inDb.close();

    expect(row).toMatchObject({ status: 'completed', recurrence: null });
    const events = auditEvents.getAuditEvents({ limit: 10 });
    const finalEvents = events.filter((e) => e.status !== 'requested');
    expect(finalEvents.map((e) => e.status)).toEqual(['succeeded', 'succeeded']);
    expect(finalEvents.map((e) => e.operation_id)).toEqual([context.messageId, context.messageId]);
    expect(finalEvents.map((e) => e.causation_id)).toEqual([context.messageId, context.messageId]);
    expect(JSON.parse(finalEvents[0].metadata_json)).toMatchObject({ replay: true, touched: 0 });
  });

  it('does not treat an independent cancel_task against completed state as replay', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-cancel-independent');

    await handleCancelTask({ taskId: 'task-cancel-independent' }, session, {
      messageId: 'out-msg-cancel-first',
    });
    await handleCancelTask({ taskId: 'task-cancel-independent' }, session, {
      messageId: 'out-msg-cancel-second',
    });
    inDb.close();

    const [event] = auditEvents
      .getAuditEvents({ operationId: 'out-msg-cancel-second', limit: 10 })
      .filter((e) => e.status !== 'requested');
    expect(event).toMatchObject({
      action: 'cancel_task',
      status: 'rejected',
      target_id: 'task-cancel-independent',
    });
    expect(JSON.parse(event.metadata_json)).toMatchObject({ touched: 0 });
    expect(JSON.parse(event.metadata_json)).not.toHaveProperty('replay');
  });

  it('audits cancel_task rejected when no live row is touched', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleCancelTask({ taskId: 'missing' }, session);
    inDb.close();

    const [event] = auditEvents.getAuditEvents({ limit: 1 });
    expect(event.status).toBe('rejected');
    expect(event.action).toBe('cancel_task');
    expect(event.target_id).toBe('missing');
  });

  function systemNotices(): string[] {
    const db = openInboundDbRaw(NOTIFICATION_DB_PATH);
    const rows = db
      .prepare("SELECT content FROM messages_in WHERE kind = 'chat' AND platform_id = ? ORDER BY seq ASC")
      .all(session.agent_group_id) as Array<{ content: string }>;
    db.close();
    return rows.map((row) => (JSON.parse(row.content) as { text: string }).text);
  }

  it('tells the agent which id matched nothing when cancel, pause or resume misses', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    inDb.close();

    await handleCancelTask({ taskId: 'task-unknown-cancel' }, session, { messageId: 'out-unknown-cancel' });
    await handlePauseTask({ taskId: 'task-unknown-pause' }, session, { messageId: 'out-unknown-pause' });
    await handleResumeTask({ taskId: 'task-unknown-resume' }, session, { messageId: 'out-unknown-resume' });
    await handleCancelTask({ taskId: 'task-unknown-cancel' }, session, { messageId: 'out-unknown-cancel' });

    const notices = systemNotices();
    expect(notices).toHaveLength(3);
    expect(notices[0]).toContain('cancel_task');
    expect(notices[0]).toContain('"task-unknown-cancel"');
    expect(notices[1]).toContain('pause_task');
    expect(notices[1]).toContain('"task-unknown-pause"');
    expect(notices[2]).toContain('resume_task');
    expect(notices[2]).toContain('"task-unknown-resume"');
    for (const notice of notices) {
      expect(notice).toContain('Nothing was changed');
      expect(notice).toContain('list_tasks');
    }
  });

  it('tells the agent when the task was already cancelled or finished', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-already-cancelled');
    inDb.close();

    await handleCancelTask({ taskId: 'task-already-cancelled' }, session, { messageId: 'out-cancel-first' });
    expect(systemNotices()).toEqual([]);
    await handlePauseTask({ taskId: 'task-already-cancelled' }, session, { messageId: 'out-pause-after-cancel' });

    const notices = systemNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('"task-already-cancelled"');
    expect(notices[0]).toContain('list_tasks');
  });

  it('tells the agent when pause or resume finds the task already in that state', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-state-mismatch');
    inDb.close();

    await handleResumeTask({ taskId: 'task-state-mismatch' }, session, { messageId: 'out-resume-pending' });
    await handlePauseTask({ taskId: 'task-state-mismatch' }, session, { messageId: 'out-pause-pending' });
    await handlePauseTask({ taskId: 'task-state-mismatch' }, session, { messageId: 'out-pause-paused' });

    const notices = systemNotices();
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('resume_task');
    expect(notices[0]).toContain('"task-state-mismatch"');
    expect(notices[0]).toContain('not paused');
    expect(notices[1]).toContain('pause_task');
    expect(notices[1]).toContain('already paused');
  });

  it('does not notify the agent when cancel, pause or resume succeeds', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-quiet-pause');
    insertPendingTask(inDb, 'task-quiet-cancel');
    inDb.close();

    await handlePauseTask({ taskId: 'task-quiet-pause' }, session, { messageId: 'out-quiet-pause' });
    await handleResumeTask({ taskId: 'task-quiet-pause' }, session, { messageId: 'out-quiet-resume' });
    await handleCancelTask({ taskId: 'task-quiet-cancel' }, session, { messageId: 'out-quiet-cancel' });

    expect(systemNotices()).toEqual([]);
  });

  it('pins cancel/pause/resume audit summary wording (success + replay)', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-pin-cancel');
    inDb.prepare("UPDATE messages_in SET recurrence = '0 9 * * *' WHERE id = ?").run('task-pin-cancel');
    await handleCancelTask({ taskId: 'task-pin-cancel' }, session, { messageId: 'out-pin-cancel' });
    await handleCancelTask({ taskId: 'task-pin-cancel' }, session, { messageId: 'out-pin-cancel' });

    insertPendingTask(inDb, 'task-pin-pr');
    await handlePauseTask({ taskId: 'task-pin-pr' }, session, { messageId: 'out-pin-pause' });
    await handleResumeTask({ taskId: 'task-pin-pr' }, session, { messageId: 'out-pin-resume' });
    inDb.close();

    const summaryFor = (op: string): Array<string | null> =>
      auditEvents
        .getAuditEvents({ operationId: op, limit: 10 })
        .filter((e) => e.status !== 'requested')
        .map((e) => e.summary);

    expect(summaryFor('out-pin-cancel')).toEqual([
      'Cancel task task-pin-cancel replay preserved previous succeeded outcome.',
      'Cancelled task task-pin-cancel; touched 1 row(s).',
    ]);
    expect(summaryFor('out-pin-pause')).toEqual(['Paused task task-pin-pr; touched 1 row(s).']);
    expect(summaryFor('out-pin-resume')).toEqual(['Resumed task task-pin-pr; touched 1 row(s).']);
  });

  it('audits pause_task and resume_task success with delivery correlation', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-pause-resume');

    await handlePauseTask({ taskId: 'task-pause-resume' }, session, { messageId: 'out-msg-pause' });
    await handleResumeTask({ taskId: 'task-pause-resume' }, session, { messageId: 'out-msg-resume' });

    const row = inDb.prepare('SELECT status FROM messages_in WHERE id = ?').get('task-pause-resume') as {
      status: string;
    };
    inDb.close();

    expect(row.status).toBe('pending');
    const pauseFinal = auditEvents
      .getAuditEvents({ operationId: 'out-msg-pause', limit: 10 })
      .find((e) => e.status !== 'requested');
    const resumeFinal = auditEvents
      .getAuditEvents({ operationId: 'out-msg-resume', limit: 10 })
      .find((e) => e.status !== 'requested');
    expect(pauseFinal).toMatchObject({ action: 'pause_task', status: 'succeeded', target_id: 'task-pause-resume' });
    expect(resumeFinal).toMatchObject({ action: 'resume_task', status: 'succeeded', target_id: 'task-pause-resume' });
  });

  it('does not let an old pause_task replay override a later resume_task', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-pause-after-resume');

    await handlePauseTask({ taskId: 'task-pause-after-resume' }, session, {
      messageId: 'out-msg-old-pause',
    });
    await handleResumeTask({ taskId: 'task-pause-after-resume' }, session, {
      messageId: 'out-msg-new-resume',
    });
    await handlePauseTask({ taskId: 'task-pause-after-resume' }, session, {
      messageId: 'out-msg-old-pause',
    });

    const row = inDb.prepare('SELECT status FROM messages_in WHERE id = ?').get('task-pause-after-resume') as {
      status: string;
    };
    inDb.close();

    expect(row.status).toBe('pending');
    const oldPauseFinals = auditEvents
      .getAuditEvents({ operationId: 'out-msg-old-pause', limit: 10 })
      .filter((e) => e.status !== 'requested');
    expect(oldPauseFinals[0]).toMatchObject({ action: 'pause_task', status: 'succeeded' });
    expect(JSON.parse(oldPauseFinals[0].metadata_json)).toMatchObject({ replay: true, touched: 0 });
  });

  it('replays pause_task and resume_task only for the same delivery operation', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-pause-replay');
    insertPendingTask(inDb, 'task-resume-replay');
    inDb.prepare("UPDATE messages_in SET status = 'paused' WHERE id = ?").run('task-resume-replay');

    await handlePauseTask({ taskId: 'task-pause-replay' }, session, { messageId: 'out-msg-pause-replay' });
    await handlePauseTask({ taskId: 'task-pause-replay' }, session, { messageId: 'out-msg-pause-replay' });
    await handlePauseTask({ taskId: 'task-pause-replay' }, session, { messageId: 'out-msg-pause-independent' });

    await handleResumeTask({ taskId: 'task-resume-replay' }, session, {
      messageId: 'out-msg-resume-replay',
    });
    await handleResumeTask({ taskId: 'task-resume-replay' }, session, {
      messageId: 'out-msg-resume-replay',
    });
    await handleResumeTask({ taskId: 'task-resume-replay' }, session, {
      messageId: 'out-msg-resume-independent',
    });
    inDb.close();

    const pauseReplay = auditEvents
      .getAuditEvents({ operationId: 'out-msg-pause-replay', limit: 10 })
      .filter((e) => e.status !== 'requested')[0];
    const pauseIndependent = auditEvents
      .getAuditEvents({ operationId: 'out-msg-pause-independent', limit: 10 })
      .find((e) => e.status !== 'requested');
    const resumeReplay = auditEvents
      .getAuditEvents({ operationId: 'out-msg-resume-replay', limit: 10 })
      .filter((e) => e.status !== 'requested')[0];
    const resumeIndependent = auditEvents
      .getAuditEvents({ operationId: 'out-msg-resume-independent', limit: 10 })
      .find((e) => e.status !== 'requested');

    expect(pauseReplay).toMatchObject({ action: 'pause_task', status: 'succeeded' });
    expect(JSON.parse(pauseReplay.metadata_json)).toMatchObject({ replay: true, touched: 0 });
    expect(pauseIndependent).toMatchObject({ action: 'pause_task', status: 'rejected' });
    expect(resumeReplay).toMatchObject({ action: 'resume_task', status: 'succeeded' });
    expect(JSON.parse(resumeReplay.metadata_json)).toMatchObject({ replay: true, touched: 0 });
    expect(resumeIndependent).toMatchObject({ action: 'resume_task', status: 'rejected' });
  });

  it('audits update_task success and rejected no-match without duplicate replay notification', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-update-audit');

    await handleUpdateTask(
      { taskId: 'task-update-audit', prompt: 'updated prompt', processAfter: '2026-05-10T00:00:00.000Z' },
      session,
      { messageId: 'out-msg-update-success' },
    );
    await handleUpdateTask({ taskId: 'missing-update' }, session, { messageId: 'out-msg-update-missing' });
    await handleUpdateTask({ taskId: 'missing-update' }, session, { messageId: 'out-msg-update-missing' });
    inDb.close();

    const notificationDb = openInboundDbRaw(NOTIFICATION_DB_PATH);
    const notifications = notificationDb
      .prepare("SELECT count(*) AS count FROM messages_in WHERE content LIKE '%update_task: no live task matched%'")
      .get() as { count: number };
    notificationDb.close();

    const success = auditEvents
      .getAuditEvents({ operationId: 'out-msg-update-success', limit: 10 })
      .find((e) => e.status !== 'requested');
    const missingFinals = auditEvents
      .getAuditEvents({ operationId: 'out-msg-update-missing', limit: 10 })
      .filter((e) => e.status !== 'requested');

    expect(success).toMatchObject({ action: 'update_task', status: 'succeeded', target_id: 'task-update-audit' });
    expect(JSON.parse(success!.metadata_json)).toMatchObject({
      touched: 1,
      fields: ['prompt', 'processAfter'],
    });
    expect(missingFinals.map((e) => e.status)).toEqual(['rejected', 'rejected']);
    expect(JSON.parse(missingFinals[0].metadata_json)).toMatchObject({ replay: true, touched: 0 });
    expect(notifications.count).toBe(1);
  });

  it('does not let an old update_task replay override a later independent update', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    insertPendingTask(inDb, 'task-update-replay');

    await handleUpdateTask({ taskId: 'task-update-replay', prompt: 'old value' }, session, {
      messageId: 'out-msg-old-update',
    });
    await handleUpdateTask({ taskId: 'task-update-replay', prompt: 'new value' }, session, {
      messageId: 'out-msg-new-update',
    });
    await handleUpdateTask({ taskId: 'task-update-replay', prompt: 'old value' }, session, {
      messageId: 'out-msg-old-update',
    });

    expect(taskPrompt(inDb, 'task-update-replay')).toBe('new value');
    inDb.close();

    const oldUpdateFinals = auditEvents
      .getAuditEvents({ operationId: 'out-msg-old-update', limit: 10 })
      .filter((e) => e.status !== 'requested');
    expect(oldUpdateFinals[0]).toMatchObject({ action: 'update_task', status: 'succeeded' });
    expect(JSON.parse(oldUpdateFinals[0].metadata_json)).toMatchObject({ replay: true, touched: 0 });
  });
});

describe('quiet follow-ups', () => {
  function taskRow(id: string) {
    const inDb = openInboundDbRaw(DB_PATH);
    try {
      return inDb
        .prepare('SELECT platform_id, channel_type, thread_id, content FROM messages_in WHERE id = ?')
        .get(id) as {
        platform_id: string | null;
        channel_type: string | null;
        thread_id: string | null;
        content: string;
      };
    } finally {
      inDb.close();
    }
  }

  function bindPrivateChat(): void {
    const created_at = '2026-05-08T00:00:00.000Z';
    createAgentGroup({ id: 'feed_agent', name: 'Feed', folder: 'feed_agent', created_at });
    createLogicalChannel({ id: 'front', name: 'Front', kind: 'front', agent_group_id: 'feed_agent', created_at });
    for (const [id, platform_id, is_group] of [
      ['mg-group', 'telegram:-100', 1],
      ['mg-dm', 'telegram:42', 0],
    ] as const) {
      createMessagingGroup({
        id,
        channel_type: 'telegram',
        platform_id,
        name: null,
        is_group,
        unknown_sender_policy: 'strict',
        created_at,
      });
      createLogicalChannelBinding({
        id: `lcb-${id}`,
        logical_channel_id: 'front',
        channel_type: 'telegram',
        platform_id,
        thread_id: is_group ? '1' : null,
        role: is_group ? 'primary' : 'secondary',
        created_at,
      });
    }
  }

  function authorizePrivateChat(): void {
    getDb()
      .prepare(
        `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
         VALUES ('feed_agent', 'dm', 'channel', 'mg-dm', '2026-05-08T00:00:00.000Z')`,
      )
      .run();
  }

  const scheduledFromGroup = {
    prompt: 'Check whether the deadline in the course office email of 2026-05-08 moved',
    script: null,
    processAfter: '2026-05-09T00:00:00.000Z',
    platformId: 'telegram:-100',
    channelType: 'telegram',
    threadId: '1',
  };

  it('runs with no automatic reply and answers in the private chat of the conversation', async () => {
    bindPrivateChat();
    authorizePrivateChat();
    const front = { ...session, logical_channel_id: 'front' };
    await handleScheduleTask({ ...scheduledFromGroup, taskId: 'task-quiet', quiet: true }, front);
    const row = taskRow('task-quiet');
    expect(row).toMatchObject({ platform_id: 'telegram:42', channel_type: 'telegram', thread_id: null });
    expect(JSON.parse(row.content)).toMatchObject({ suppress_result_text: true, proactive: 'follow-up' });
  });

  it('keeps the scheduled route when the group may not send to the private chat', async () => {
    bindPrivateChat();
    const front = { ...session, logical_channel_id: 'front' };
    await handleScheduleTask({ ...scheduledFromGroup, taskId: 'task-quiet-unauthorized', quiet: true }, front);
    expect(taskRow('task-quiet-unauthorized')).toMatchObject({ platform_id: 'telegram:-100', thread_id: '1' });
  });

  it('puts a follow-up set in a run without a channel into the conversation of the chat it speaks in', async () => {
    bindPrivateChat();
    authorizePrivateChat();
    const home: Session = {
      ...session,
      id: 'sess-scheduling-front-home',
      logical_channel_id: 'front',
      messaging_group_id: 'mg-group',
      thread_id: '1',
    };
    createSession(home);
    const homeDb = path.join(TEST_DIR, 'v2-sessions', home.agent_group_id, home.id, 'inbound.db');
    fs.mkdirSync(path.dirname(homeDb), { recursive: true });
    ensureSchema(homeDb, 'inbound');
    const fromRun = { ...scheduledFromGroup, platformId: 'telegram:42', threadId: null };
    await handleScheduleTask({ ...fromRun, taskId: 'task-quiet-from-run', quiet: true }, session);
    expect(taskRow('task-quiet-from-run')).toBeUndefined();
    const inDb = openInboundDbRaw(homeDb);
    try {
      const row = inDb
        .prepare('SELECT platform_id, thread_id, content FROM messages_in WHERE id = ?')
        .get('task-quiet-from-run') as { platform_id: string; thread_id: string | null; content: string };
      expect(row).toMatchObject({ platform_id: 'telegram:42', thread_id: null });
      expect(JSON.parse(row.content)).toMatchObject({ proactive: 'follow-up', suppress_result_text: true });
    } finally {
      inDb.close();
    }
    await handleScheduleTask({ ...fromRun, taskId: 'task-plain-from-run' }, session);
    expect(taskRow('task-plain-from-run')).toMatchObject({ platform_id: 'telegram:42' });
  });

  it('leaves a reminder the user asked for as it was scheduled', async () => {
    bindPrivateChat();
    const front = { ...session, logical_channel_id: 'front' };
    await handleScheduleTask({ ...scheduledFromGroup, taskId: 'task-reminder' }, front);
    const row = taskRow('task-reminder');
    expect(row).toMatchObject({ platform_id: 'telegram:-100', thread_id: '1' });
    const content = JSON.parse(row.content);
    expect(content.suppress_result_text).toBeUndefined();
    expect(content.proactive).toBeUndefined();
  });
});
