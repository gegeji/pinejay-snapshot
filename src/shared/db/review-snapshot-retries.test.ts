import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb } from './connection.js';
import {
  REVIEW_POLICY_REVISION,
  REVIEW_SNAPSHOT_MAX_ATTEMPTS,
  getReviewSnapshotRetry,
  listReviewSnapshotRetryTransitions,
  recordReviewSnapshotFailure,
} from './review-snapshot-retries.js';
import { initMigratedTestDb } from './__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  getDb()
    .prepare('INSERT INTO agent_groups (id, name, folder, created_at) VALUES (?, ?, ?, ?)')
    .run('agent', 'Agent', 'agent', '2026-09-05T00:00:00.000Z');
  getDb()
    .prepare('INSERT INTO sessions (id, agent_group_id, created_at) VALUES (?, ?, ?)')
    .run('session', 'agent', '2026-09-05T00:00:00.000Z');
});

afterEach(() => closeDb());

describe('review snapshot retry state', () => {
  it('exhausts one failing snapshot across calendar days', () => {
    const first = new Date('2026-09-01T10:00:00.000Z');
    recordReviewSnapshotFailure({ sessionId: 'session', snapshotSeq: 71, failureClass: 'timeout', now: first });
    const second = recordReviewSnapshotFailure({
      sessionId: 'session',
      snapshotSeq: 71,
      failureClass: 'timeout',
      now: new Date('2026-09-02T10:00:00.000Z'),
    });
    const third = recordReviewSnapshotFailure({
      sessionId: 'session',
      snapshotSeq: 71,
      failureClass: 'provider',
      now: new Date('2026-09-03T10:00:00.000Z'),
    });

    expect(second).toMatchObject({ attempts: 2, status: 'retrying' });
    expect(third).toMatchObject({ attempts: REVIEW_SNAPSHOT_MAX_ATTEMPTS, status: 'exhausted', nextRetryAt: null });
  });

  it('blocks malformed proposal input immediately instead of scheduling a retry', () => {
    const state = recordReviewSnapshotFailure({
      sessionId: 'session',
      snapshotSeq: 88,
      failureClass: 'invalid_proposal',
      error: 'operation contains unknown keys',
      now: new Date('2026-09-01T10:00:00.000Z'),
    });

    expect(state).toMatchObject({
      attempts: 1,
      status: 'blocked',
      nextRetryAt: null,
      lastErrorClass: 'invalid_proposal',
    });
    expect(listReviewSnapshotRetryTransitions('session', 88)).toEqual([
      expect.objectContaining({ reason: 'failure:invalid_proposal', fromStatus: null, toStatus: 'blocked' }),
    ]);
  });

  it('reads a failure class written under the retired verifier as unknown', () => {
    getDb()
      .prepare(
        `INSERT INTO review_snapshot_retries
           (session_id, snapshot_seq, verifier_revision, status, attempts, last_error_class,
            last_error, next_retry_at, last_reopened_reason, created_at, updated_at)
         VALUES ('session', 120, 'restricted-verifier-v2', 'blocked', 1, 'invalid_probe', 'bad probe', NULL, NULL, ?, ?)`,
      )
      .run('2026-09-10T00:00:00.000Z', '2026-09-10T00:00:00.000Z');

    expect(getReviewSnapshotRetry('session', 120)).toMatchObject({ status: 'blocked', lastErrorClass: 'unknown' });
  });

  it('reads a rollback class written before automatic rollback was retired', () => {
    getDb()
      .prepare(
        `INSERT INTO review_snapshot_retries
           (session_id, snapshot_seq, verifier_revision, status, attempts, last_error_class,
            last_error, next_retry_at, last_reopened_reason, created_at, updated_at)
         VALUES ('session', 130, ?, 'blocked', 1, 'rollback', 'rolled back', NULL, NULL, ?, ?)`,
      )
      .run(REVIEW_POLICY_REVISION, '2026-09-10T00:00:00.000Z', '2026-09-10T00:00:00.000Z');

    expect(getReviewSnapshotRetry('session', 130)).toMatchObject({ status: 'blocked', lastErrorClass: 'rollback' });
  });
});
