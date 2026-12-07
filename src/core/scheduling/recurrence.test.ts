import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { ensureSchema, openInboundDbRaw } from '../../shared/db/session-db.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { insertTask } from './db.js';
import { handleRecurrence } from './recurrence.js';
import { recurringOccurrenceId } from '../../shared/contracts/shared/effects.js';
import type { Session } from '../../shared/types.js';

const TEST_DIR = '/tmp/nanoclaw-recurrence-test';
const DB_PATH = path.join(TEST_DIR, 'inbound.db');

function freshDb() {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  ensureSchema(DB_PATH, 'inbound');
  return openInboundDbRaw(DB_PATH);
}

function fakeSession(): Session {
  return {
    id: 'sess-test',
    agent_group_id: 'ag-test',
    messaging_group_id: 'mg-test',
    thread_id: null,
    status: 'active',
    created_at: new Date().toISOString(),
    last_active: new Date().toISOString(),
    container_status: 'stopped',
  } as Session;
}

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('handleRecurrence', () => {
  it('clones a completed recurring task with a next-run in the future', async () => {
    const db = freshDb();
    insertTask(db, {
      id: 'task-1',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: '0 9 * * *',
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'daily digest' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-1'`).run();

    await handleRecurrence(db, fakeSession(), hostInstall.timezone);

    const rows = db
      .prepare(`SELECT id, status, process_after, recurrence, series_id FROM messages_in ORDER BY seq`)
      .all() as Array<{
      id: string;
      status: string;
      process_after: string;
      recurrence: string | null;
      series_id: string;
    }>;
    expect(rows).toHaveLength(2);
    const original = rows.find((r) => r.id === 'task-1')!;
    const follow = rows.find((r) => r.id !== 'task-1')!;
    expect(original.recurrence).toBeNull();
    expect(follow.status).toBe('pending');
    expect(follow.recurrence).toBe('0 9 * * *');
    expect(follow.series_id).toBe('task-1');
    expect(new Date(follow.process_after).getTime()).toBeGreaterThan(Date.now());
  });

  it('does not clone rows whose recurrence is already cleared', async () => {
    const db = freshDb();
    insertTask(db, {
      id: 'task-1',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: null,
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'one-off' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-1'`).run();

    await handleRecurrence(db, fakeSession(), hostInstall.timezone);

    const count = (db.prepare(`SELECT COUNT(*) AS c FROM messages_in`).get() as { c: number }).c;
    expect(count).toBe(1);
  });
});

describe('handleRecurrence arms the next occurrence exactly once', () => {
  function completedRecurring(db: ReturnType<typeof freshDb>, id: string) {
    insertTask(db, {
      id,
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: '0 9 * * *',
      platformId: null,
      channelType: null,
      threadId: null,
      content: JSON.stringify({ prompt: 'daily' }),
    });
    db.prepare("UPDATE messages_in SET status='completed' WHERE id=?").run(id);
  }

  function series(db: ReturnType<typeof freshDb>, id: string) {
    return db
      .prepare('SELECT id, status, recurrence, process_after FROM messages_in WHERE series_id = ? ORDER BY seq')
      .all(id) as Array<{ id: string; status: string; recurrence: string | null; process_after: string }>;
  }

  it('derives the next id from the series and due time', () => {
    const db = freshDb();
    completedRecurring(db, 'series-a');
    handleRecurrence(db, fakeSession(), hostInstall.timezone);
    const [, next] = series(db, 'series-a');
    expect(next.id).toBe(recurringOccurrenceId('series-a', next.process_after));
    db.close();
  });

  it('inserts nothing when clearing the current occurrence fails, so a retry cannot leave two', () => {
    const db = freshDb();
    completedRecurring(db, 'series-b');
    db.exec(`CREATE TRIGGER fail_clear BEFORE UPDATE OF recurrence ON messages_in
             BEGIN SELECT RAISE(ABORT, 'simulated crash'); END`);
    handleRecurrence(db, fakeSession(), hostInstall.timezone);
    expect(series(db, 'series-b')).toHaveLength(1);
    expect(series(db, 'series-b')[0].recurrence).toBe('0 9 * * *');

    db.exec('DROP TRIGGER fail_clear');
    handleRecurrence(db, fakeSession(), hostInstall.timezone);
    handleRecurrence(db, fakeSession(), hostInstall.timezone);
    const rows = series(db, 'series-b');
    expect(rows).toHaveLength(2);
    expect(rows[0].recurrence).toBeNull();
    expect(rows[1].status).toBe('pending');
    db.close();
  });

  it('keeps one next occurrence when an old writer left the current row armed', () => {
    const db = freshDb();
    completedRecurring(db, 'series-c');
    handleRecurrence(db, fakeSession(), hostInstall.timezone);
    db.prepare("UPDATE messages_in SET recurrence = '0 9 * * *' WHERE id = 'series-c'").run();
    handleRecurrence(db, fakeSession(), hostInstall.timezone);
    expect(series(db, 'series-c')).toHaveLength(2);
    db.close();
  });
});
