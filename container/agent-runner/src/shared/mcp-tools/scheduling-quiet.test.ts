import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from '../../core/db/connection.js';
import { setCurrentTurn } from '../../core/db/current-turn.js';
import { getUndeliveredMessages } from '../../core/db/messages-out.js';
import { scheduleTask } from './scheduling.js';

describe('schedule_task quiet follow-ups', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('marks a one-off quiet follow-up for the host, and leaves ordinary tasks unmarked', async () => {
    expect(
      (
        await scheduleTask.handler({
          prompt: 'check the report deadline',
          processAfter: '2026-12-03T09:00:00',
          quiet: true,
        })
      ).isError,
    ).toBeFalsy();
    await scheduleTask.handler({ prompt: 'remind me to call', processAfter: '2026-12-03T10:00:00' });
    const [quiet, ordinary] = getUndeliveredMessages().map((row) => JSON.parse(row.content));
    expect(quiet).toMatchObject({ action: 'schedule_task', quiet: true });
    expect(ordinary.quiet).toBeUndefined();
  });

  it('names the task route in a task turn of a session without a channel, as a mail check runs', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id,seq,kind,timestamp,status,trigger,channel_type,platform_id,thread_id,content)
         VALUES ('wake-1',2,'task',?,'processing',1,'telegram','telegram:42',NULL,?)`,
      )
      .run(new Date().toISOString(), JSON.stringify({ prompt: '[Mail check]', proactive: 'mail-wake' }));
    setCurrentTurn({ classification: 'task', sessionId: 's1', taskId: 'wake-1', inReplyTo: 'wake-1' });
    await scheduleTask.handler({ prompt: 'check the form', processAfter: '2026-12-03T09:00:00', quiet: true });
    await scheduleTask.handler({ prompt: 'plain', processAfter: '2026-12-03T09:00:00' });
    const [quiet, ordinary] = getUndeliveredMessages().map((row) => JSON.parse(row.content));
    expect(quiet).toMatchObject({ quiet: true, channelType: 'telegram', platformId: 'telegram:42', threadId: null });
    expect(ordinary.platformId).toBeNull();
  });

  it('refuses a recurring quiet task', async () => {
    const result = await scheduleTask.handler({
      prompt: 'check',
      processAfter: '2026-12-03T09:00:00',
      recurrence: '0 9 * * *',
      quiet: true,
    });
    expect(result.isError).toBe(true);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });
});
