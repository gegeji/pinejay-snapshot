import fs from 'fs';
import path from 'path';
import { describe, it, expect, afterEach } from 'vitest';

import { ensureSchema, openInboundDbRaw } from '../../shared/db/session-db.js';
import {
  MAX_PENDING_SUGGESTED_JOBS,
  getSuggestedJob,
  listSuggestedJobs,
  proposeSuggestedJob,
  resolveSuggestedJob,
  type ProposeSuggestedJobInput,
} from './suggested-jobs-db.js';

const TEST_DIR = '/tmp/nanoclaw-suggested-jobs-db-test';
const DB_PATH = path.join(TEST_DIR, 'inbound.db');

function freshDb() {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  ensureSchema(DB_PATH, 'inbound');
  return openInboundDbRaw(DB_PATH);
}

function input(overrides: Partial<ProposeSuggestedJobInput> = {}): ProposeSuggestedJobInput {
  return {
    id: 'sug-1',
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

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('proposeSuggestedJob', () => {
  it('inserts a pending row on first proposal', () => {
    const db = freshDb();
    const result = proposeSuggestedJob(db, input());
    expect(result).toEqual({ outcome: 'proposed', id: 'sug-1' });
    const row = getSuggestedJob(db, 'sug-1');
    expect(row?.status).toBe('pending');
    expect(row?.dedup_key).toBe('morning-brief');
    db.close();
  });

  it('reports duplicate for a second proposal with the same dedup_key while pending', () => {
    const db = freshDb();
    proposeSuggestedJob(db, input());
    const result = proposeSuggestedJob(db, input({ id: 'sug-2' }));
    expect(result).toEqual({ outcome: 'duplicate', id: 'sug-1', status: 'pending' });
    expect(listSuggestedJobs(db)).toHaveLength(1);
    db.close();
  });

  it('never re-proposes a dismissed suggestion for the same dedup_key', () => {
    const db = freshDb();
    proposeSuggestedJob(db, input());
    resolveSuggestedJob(db, 'sug-1', 'dismissed');

    const result = proposeSuggestedJob(db, input({ id: 'sug-2' }));
    expect(result).toEqual({ outcome: 'dismissed-previously', id: 'sug-1' });
    expect(listSuggestedJobs(db)).toHaveLength(1);
    db.close();
  });

  it('reports duplicate (not re-created) once a suggestion has been accepted', () => {
    const db = freshDb();
    proposeSuggestedJob(db, input());
    resolveSuggestedJob(db, 'sug-1', 'accepted', 'task-1');

    const result = proposeSuggestedJob(db, input({ id: 'sug-2' }));
    expect(result).toEqual({ outcome: 'duplicate', id: 'sug-1', status: 'accepted' });
    db.close();
  });

  it('enforces the max-pending cap', () => {
    const db = freshDb();
    for (let i = 0; i < MAX_PENDING_SUGGESTED_JOBS; i++) {
      const result = proposeSuggestedJob(db, input({ id: `sug-${i}`, dedupKey: `key-${i}` }));
      expect(result.outcome).toBe('proposed');
    }

    const result = proposeSuggestedJob(db, input({ id: 'sug-overflow', dedupKey: 'key-overflow' }));
    expect(result).toEqual({ outcome: 'cap-reached', pendingCount: MAX_PENDING_SUGGESTED_JOBS });
    expect(listSuggestedJobs(db, 'pending')).toHaveLength(MAX_PENDING_SUGGESTED_JOBS);
    db.close();
  });

  it('does not count resolved suggestions against the pending cap', () => {
    const db = freshDb();
    for (let i = 0; i < MAX_PENDING_SUGGESTED_JOBS; i++) {
      proposeSuggestedJob(db, input({ id: `sug-${i}`, dedupKey: `key-${i}` }));
    }
    resolveSuggestedJob(db, 'sug-0', 'dismissed');

    const result = proposeSuggestedJob(db, input({ id: 'sug-new', dedupKey: 'key-new' }));
    expect(result.outcome).toBe('proposed');
    db.close();
  });
});

describe('resolveSuggestedJob', () => {
  it('resolves a pending suggestion and stamps resolved_task_id', () => {
    const db = freshDb();
    proposeSuggestedJob(db, input());
    const touched = resolveSuggestedJob(db, 'sug-1', 'accepted', 'task-42');
    expect(touched).toBe(1);
    const row = getSuggestedJob(db, 'sug-1');
    expect(row?.status).toBe('accepted');
    expect(row?.resolved_task_id).toBe('task-42');
    expect(row?.resolved_at).not.toBeNull();
    db.close();
  });

  it('is idempotent — resolving an already-resolved suggestion touches 0 rows', () => {
    const db = freshDb();
    proposeSuggestedJob(db, input());
    resolveSuggestedJob(db, 'sug-1', 'accepted', 'task-42');

    const secondAttempt = resolveSuggestedJob(db, 'sug-1', 'dismissed');
    expect(secondAttempt).toBe(0);
    expect(getSuggestedJob(db, 'sug-1')?.status).toBe('accepted');
    db.close();
  });

  it('returns 0 for an unknown id', () => {
    const db = freshDb();
    expect(resolveSuggestedJob(db, 'does-not-exist', 'dismissed')).toBe(0);
    db.close();
  });
});

describe('listSuggestedJobs', () => {
  it('orders by created_at ascending and filters by status', () => {
    const db = freshDb();
    proposeSuggestedJob(db, input({ id: 'sug-a', dedupKey: 'key-a' }));
    proposeSuggestedJob(db, input({ id: 'sug-b', dedupKey: 'key-b' }));
    resolveSuggestedJob(db, 'sug-a', 'accepted', 'task-a');

    expect(listSuggestedJobs(db).map((r) => r.id)).toEqual(['sug-a', 'sug-b']);
    expect(listSuggestedJobs(db, 'pending').map((r) => r.id)).toEqual(['sug-b']);
    expect(listSuggestedJobs(db, 'accepted').map((r) => r.id)).toEqual(['sug-a']);
    db.close();
  });
});
