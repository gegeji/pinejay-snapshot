import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { markCompleted, markCrashed, markProcessing } from '../../core/db/messages-in.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { listTasks, scheduleTask, updateTask } from './scheduling.js';
import { resultText } from './test-helpers.js';

describe('schedule_task / update_task recurrence validation', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('rejects an invalid cron recurrence on schedule_task instead of persisting a poison row', async () => {
    const result = await scheduleTask.handler({
      prompt: 'brief me',
      processAfter: '2026-08-01T09:00:00',
      recurrence: 'every day at 9am',
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('invalid cron recurrence');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('accepts a valid cron recurrence on schedule_task', async () => {
    const result = await scheduleTask.handler({
      prompt: 'brief me',
      processAfter: '2026-08-01T09:00:00',
      recurrence: '0 9 * * 1-5',
    });
    expect(result.isError).toBeFalsy();
    expect(getUndeliveredMessages()).toHaveLength(1);
  });

  it('rejects an invalid cron recurrence on update_task', async () => {
    const result = await updateTask.handler({ taskId: 'task-1', recurrence: 'every day at 9am' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('invalid cron recurrence');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('rejects a recurrence that is not a string at validation, before any task code runs', async () => {
    const result = await scheduleTask.handler({
      prompt: 'brief me',
      processAfter: '2026-08-01T09:00:00',
      recurrence: 5,
    });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toStartWith('Error: Invalid arguments for schedule_task: recurrence');
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('still allows clearing recurrence with an empty string on update_task', async () => {
    const result = await updateTask.handler({ taskId: 'task-1', recurrence: '' });
    expect(result.isError).toBeFalsy();
    expect(getUndeliveredMessages()).toHaveLength(1);
  });
});

describe('list_tasks after a reminder fires', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  function insertTask(id: string, seriesId: string, prompt: string, recurrence: string | null = null): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, process_after, recurrence, series_id, content)
         VALUES (?, 'task', datetime('now'), 'pending', '2026-08-01T09:00:00.000Z', ?, ?, ?)`,
      )
      .run(id, recurrence, seriesId, JSON.stringify({ prompt }));
  }

  async function listText(args: Record<string, unknown> = {}): Promise<string> {
    const result = await listTasks.handler(args);
    expect(result.isError).toBeFalsy();
    return resultText(result);
  }

  it('drops a one-off reminder this container has already run or is running', async () => {
    insertTask('task-done', 'task-done', 'remind about the dentist');
    insertTask('task-running', 'task-running', 'remind about the train');
    insertTask('task-later', 'task-later', 'remind about the rent');
    markCompleted(['task-done']);
    markProcessing(['task-running']);

    const text = await listText();
    expect(text).not.toContain('dentist');
    expect(text).not.toContain('train');
    expect(text).toContain('task-later [pending]');
    expect(await listText({ status: 'pending' })).not.toContain('dentist');
  });

  it('marks a fired recurring task as fired until its next run is scheduled', async () => {
    insertTask('task-daily-1', 'series-daily', 'morning brief', '0 9 * * *');
    markCompleted(['task-daily-1']);

    const text = await listText();
    expect(text).toContain('series-daily [fired]');
    expect(text).not.toContain('[pending]');
    expect(await listText({ status: 'pending' })).not.toContain('series-daily');
  });

  it('keeps a crashed attempt pending because the host will retry it', async () => {
    insertTask('task-retry', 'task-retry', 'remind about the call');
    markCrashed(['task-retry']);

    expect(await listText()).toContain('task-retry [pending]');
  });
});
