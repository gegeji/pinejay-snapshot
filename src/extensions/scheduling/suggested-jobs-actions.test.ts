import fs from 'fs';
import path from 'path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { ensureSchema, openInboundDbRaw } from '../../shared/db/session-db.js';
import type { Session } from '../../shared/types.js';

const fixtureRoot = vi.hoisted(() => '/tmp/nanoclaw-suggested-jobs-actions');
vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    get DATA_DIR() {
      return fixtureRoot;
    },
  };
});

import {
  handleAcceptSuggestedJob,
  handleDismissSuggestedJob,
  handleProposeSuggestedJob,
} from './suggested-jobs-actions.js';
import type { SuggestedJobStore } from '../../shared/contracts/host-capabilities.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { schedulingHost } from './host-context.js';
import { suggestedJobStore } from './suggested-jobs-db.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let failAfterTaskInsert = false;
const store: SuggestedJobStore = {
  ...suggestedJobStore,
  accept: (db, suggestionId, task, insertTask) =>
    suggestedJobStore.accept(db, suggestionId, task, (row) => {
      const created = insertTask(row);
      if (failAfterTaskInsert) {
        failAfterTaskInsert = false;
        throw new Error('simulated crash between insertTask and resolveSuggestedJob');
      }
      return created;
    }),
};

const capabilities = createHostCapabilities({ suggestedJobs: store });
schedulingHost.set({ agent: capabilities.agent, sessions: capabilities.sessions, timezone: hostInstall.timezone });

const session: Session = {
  id: 'sess-suggested-jobs-actions',
  agent_group_id: 'feed_agent',
  messaging_group_id: null,
  thread_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-07-01T00:00:00.000Z',
};

const SESSION_DIR = path.join(fixtureRoot, 'v2-sessions', session.agent_group_id, session.id);
const DB_PATH = path.join(SESSION_DIR, 'inbound.db');

function proposeContent(overrides: Record<string, unknown> = {}) {
  return {
    suggestionId: 'sug-1',
    blueprintId: 'morning-brief',
    prompt: 'compile a morning brief',
    recurrence: '0 8 * * *',
    dedupKey: 'morning-brief',
    platformId: 'telegram-chat-1',
    channelType: 'telegram',
    threadId: null,
    ...overrides,
  };
}

beforeEach(() => {
  if (fs.existsSync(SESSION_DIR)) fs.rmSync(SESSION_DIR, { recursive: true });
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  initMigratedTestDb();
  ensureSchema(DB_PATH, 'inbound');
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  if (fs.existsSync(SESSION_DIR)) fs.rmSync(SESSION_DIR, { recursive: true });
});

function readSuggestedJob(id: string) {
  const db = openInboundDbRaw(DB_PATH);
  const row = db.prepare('SELECT * FROM suggested_jobs WHERE id = ?').get(id) as
    { status: string; resolved_task_id: string | null } | undefined;
  db.close();
  return row;
}

function readTasks() {
  const db = openInboundDbRaw(DB_PATH);
  const rows = db.prepare("SELECT id, content, recurrence FROM messages_in WHERE kind = 'task'").all() as Array<{
    id: string;
    content: string;
    recurrence: string | null;
  }>;
  db.close();
  return rows;
}

describe('handleProposeSuggestedJob', () => {
  it('inserts a pending suggestion', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    inDb.close();

    const row = readSuggestedJob('sug-1');
    expect(row?.status).toBe('pending');
  });

  it('drops silently (logs only) when required fields are missing', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob({ suggestionId: 'sug-bad' }, session);
    inDb.close();

    expect(readSuggestedJob('sug-bad')).toBeUndefined();
  });

  it('is a no-op for a dedup_key already dismissed previously', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    await handleDismissSuggestedJob({ suggestionId: 'sug-1' }, session);
    await handleProposeSuggestedJob(proposeContent({ suggestionId: 'sug-2' }), session);
    inDb.close();

    expect(readSuggestedJob('sug-1')?.status).toBe('dismissed');
    expect(readSuggestedJob('sug-2')).toBeUndefined();
  });
});

describe('handleAcceptSuggestedJob', () => {
  it('turns a pending suggestion into a live scheduled task', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    await handleAcceptSuggestedJob({ suggestionId: 'sug-1' }, session);
    inDb.close();

    const row = readSuggestedJob('sug-1');
    expect(row?.status).toBe('accepted');
    expect(row?.resolved_task_id).toBeTruthy();

    const tasks = readTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].recurrence).toBe('0 8 * * *');
    expect(JSON.parse(tasks[0].content)).toMatchObject({ prompt: 'compile a morning brief' });
  });

  it('is idempotent — accepting twice only creates one task', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    await handleAcceptSuggestedJob({ suggestionId: 'sug-1' }, session);
    await handleAcceptSuggestedJob({ suggestionId: 'sug-1' }, session);
    inDb.close();

    expect(readTasks()).toHaveLength(1);
  });

  it('does not create a second task when a crash lands between the INSERT and the resolve UPDATE', async () => {
    failAfterTaskInsert = true;

    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    await expect(handleAcceptSuggestedJob({ suggestionId: 'sug-1' }, session)).rejects.toThrow('simulated crash');
    expect(readSuggestedJob('sug-1')?.status).toBe('pending');
    expect(readTasks()).toHaveLength(0);

    await handleAcceptSuggestedJob({ suggestionId: 'sug-1' }, session);
    inDb.close();

    expect(readSuggestedJob('sug-1')?.status).toBe('accepted');
    expect(readTasks()).toHaveLength(1);
  });

  it('no-ops for an unknown suggestion id', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleAcceptSuggestedJob({ suggestionId: 'does-not-exist' }, session);
    inDb.close();

    expect(readTasks()).toHaveLength(0);
  });
});

describe('handleDismissSuggestedJob', () => {
  it('resolves a pending suggestion to dismissed without creating a task', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    await handleDismissSuggestedJob({ suggestionId: 'sug-1' }, session);
    inDb.close();

    expect(readSuggestedJob('sug-1')?.status).toBe('dismissed');
    expect(readTasks()).toHaveLength(0);
  });

  it('is idempotent — dismissing an already-accepted suggestion does not undo it', async () => {
    const inDb = openInboundDbRaw(DB_PATH);
    await handleProposeSuggestedJob(proposeContent(), session);
    await handleAcceptSuggestedJob({ suggestionId: 'sug-1' }, session);
    await handleDismissSuggestedJob({ suggestionId: 'sug-1' }, session);
    inDb.close();

    expect(readSuggestedJob('sug-1')?.status).toBe('accepted');
  });
});
