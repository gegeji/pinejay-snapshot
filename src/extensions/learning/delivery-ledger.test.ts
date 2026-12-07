import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';

import { migration076CreateLearningDeliveryLedger } from '../../shared/db/migrations/076-learning-delivery-ledger.js';
import {
  markLearningDeliveryStateCommitted,
  markLearningDeliveryVisible,
  reserveLearningDelivery,
} from './delivery-ledger.js';

describe('learning delivery ledger', () => {
  test('reserves once and advances observed delivery monotonically', () => {
    const db = new Database(':memory:');
    migration076CreateLearningDeliveryLedger.up(db);
    const input = {
      operationId: 'turn-1',
      courseKey: 'course',
      learnerKey: 'owner',
      actorUserId: 'owner-id',
      sessionId: 'session',
      inReplyTo: 'learner-1',
      update: {
        event: 'teaching_delivered' as const,
        expected_episode_version: 2,
        delivery: { kind: 'teaching' as const, summary: 'Lesson', goal_ids: ['goal'] },
      },
      now: '2026-08-01T00:00:00.000Z',
      db,
    };
    expect(reserveLearningDelivery(input).visible_status).toBe('prepared');
    expect(reserveLearningDelivery(input).operation_id).toBe('turn-1');
    expect(
      markLearningDeliveryVisible({ operationId: 'turn-1', platformMessageId: 'telegram:42', db }).visible_status,
    ).toBe('delivered');
    expect(markLearningDeliveryStateCommitted('turn-1', db).state_status).toBe('committed');
    db.close();
  });

  test('rejects operation id reuse with different state intent', () => {
    const db = new Database(':memory:');
    migration076CreateLearningDeliveryLedger.up(db);
    const base = {
      operationId: 'turn-1',
      courseKey: 'course',
      learnerKey: 'owner',
      actorUserId: 'owner-id',
      sessionId: 'session',
      inReplyTo: 'learner-1',
      db,
    };
    reserveLearningDelivery({
      ...base,
      update: {
        event: 'teaching_delivered',
        expected_episode_version: 2,
        delivery: { kind: 'teaching', summary: 'First', goal_ids: ['goal'] },
      },
    });
    expect(() =>
      reserveLearningDelivery({
        ...base,
        update: {
          event: 'teaching_delivered',
          expected_episode_version: 2,
          delivery: { kind: 'teaching', summary: 'Changed', goal_ids: ['goal'] },
        },
      }),
    ).toThrow('reused with different content');
    db.close();
  });
});
