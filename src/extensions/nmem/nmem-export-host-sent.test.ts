import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pushes: string[][] = [];
vi.mock('child_process', () => ({
  execFile: (
    _bin: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out: { stdout: string }) => void,
  ) => {
    pushes.push(args);
    cb(null, { stdout: '' });
  },
}));
vi.mock('./nmem-cli.js', () => ({
  nmemApiUrl: () => 'http://nmem.invalid',
  nmemAuthHeaders: () => ({}),
  nmemBin: () => 'nmem',
  nmemCliEnv: () => ({}),
}));

import { closeDb } from '../../shared/db/index.js';
import { ensureSchema, insertMessage, recordHostSentMessage } from '../../shared/db/session-db.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import type { Session } from '../../shared/types.js';
import { nmemSettings } from './host-context.js';
import { _resetExportCoalescingForTest, _setProbeCacheForTest, exportSessionToNmem } from './nmem-export.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

nmemSettings.set(hostExtensionSettings);

const session = {
  id: 'sess-export-1',
  agent_group_id: 'qa_agent',
  messaging_group_id: 'mg-1',
  logical_channel_id: 'qa',
} as Session;

let dir: string;
let inDb: Database.Database;
let outDb: Database.Database;

function userMessage(id: string, text: string, timestamp: string): void {
  insertMessage(inDb, {
    id,
    kind: 'chat',
    timestamp,
    platformId: 'tg-1',
    channelType: 'telegram',
    threadId: null,
    content: JSON.stringify({ text }),
    processAfter: null,
    recurrence: null,
  });
}

function hostSent(id: string, content: object, timestamp: string): void {
  recordHostSentMessage(inDb, {
    id,
    kind: 'chat',
    timestamp,
    channelType: 'telegram',
    platformId: 'tg-1',
    threadId: null,
    content: JSON.stringify(content),
  });
}

async function sweep(): Promise<void> {
  _setProbeCacheForTest({ at: Date.now(), ok: true });
  const first = exportSessionToNmem(session, inDb, outDb);
  if (first) await first;
  await exportSessionToNmem(session, inDb, outDb);
}

function pushedMessages(args: string[]): Array<{ role: string; content: string }> {
  return JSON.parse(args[args.indexOf('-m') + 1]) as Array<{ role: string; content: string }>;
}

beforeEach(() => {
  initMigratedTestDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nmem-export-host-'));
  ensureSchema(path.join(dir, 'inbound.db'), 'inbound');
  ensureSchema(path.join(dir, 'outbound.db'), 'outbound');
  inDb = new Database(path.join(dir, 'inbound.db'));
  outDb = new Database(path.join(dir, 'outbound.db'));
  pushes.length = 0;
  _resetExportCoalescingForTest();
});

afterEach(() => {
  inDb.close();
  outDb.close();
  closeDb();
  _setProbeCacheForTest(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Host-sent messages in the chat export', () => {
  it('pushes a delivered Host message as the assistant, once, and only its text rows', async () => {
    userMessage('in-1', 'What did the weekly review say?', '2026-01-05T09:00:00.000Z');
    hostSent('review-1', { text: 'Weekly review: three open errands.' }, '2026-01-05T09:01:00.000Z');
    hostSent('edit-1', { operation: 'edit', text: 'not conversation' }, '2026-01-05T09:02:00.000Z');

    await sweep();
    expect(pushes).toHaveLength(1);
    expect(pushes[0].slice(0, 2)).toEqual(['t', 'import']);
    expect(pushedMessages(pushes[0])).toEqual([
      { role: 'user', content: 'What did the weekly review say?' },
      { role: 'assistant', content: 'Weekly review: three open errands.' },
    ]);

    await sweep();
    expect(pushes).toHaveLength(1);

    hostSent('reminder-1', { text: 'Reminder: return the library book.' }, '2026-01-05T10:00:00.000Z');
    userMessage('in-2', 'Thanks', '2026-01-05T10:01:00.000Z');
    await sweep();
    expect(pushes).toHaveLength(2);
    expect(pushes[1].slice(0, 2)).toEqual(['t', 'append']);
    expect(pushedMessages(pushes[1])).toEqual([
      { role: 'assistant', content: 'Reminder: return the library book.' },
      { role: 'user', content: 'Thanks' },
    ]);
    expect(pushes[1][pushes[1].indexOf('--idempotency-key') + 1]).toMatch(/^sess-export-1:in\d+:out0$/);
  });

  it('records each Host message once and keeps inbound rows after it in sequence', () => {
    userMessage('in-1', 'first', '2026-01-05T09:00:00.000Z');
    hostSent('review-1', { text: 'review' }, '2026-01-05T09:01:00.000Z');
    hostSent('review-1', { text: 'review' }, '2026-01-05T09:01:00.000Z');
    userMessage('in-2', 'second', '2026-01-05T09:02:00.000Z');

    const hostRows = inDb.prepare('SELECT seq FROM host_sent_messages').all() as Array<{ seq: number }>;
    const inRows = inDb.prepare('SELECT id, seq FROM messages_in ORDER BY seq').all() as Array<{
      id: string;
      seq: number;
    }>;
    expect(hostRows).toHaveLength(1);
    expect(inRows[0].seq).toBeLessThan(hostRows[0].seq);
    expect(inRows[1].seq).toBeGreaterThan(hostRows[0].seq);
    expect(hostRows[0].seq % 2).toBe(0);
  });
});
