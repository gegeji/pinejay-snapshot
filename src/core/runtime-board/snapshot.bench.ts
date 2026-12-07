import { test, describe, beforeAll, afterAll } from 'vitest';

import { closeDb, initTestDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { collectRuntimeBoardSnapshotV2 } from './snapshot-v2.js';
import type { EventView } from './types-v2.js';

let benchEvents: EventView[] = [];

beforeAll(() => {
  const db = initTestDb();
  runMigrations(db);

  benchEvents = [];
  for (let s = 0; s < 10; s++) {
    for (let i = 0; i < 20; i++) {
      benchEvents.push({
        id: `evt_bench_${s}_${i}`,
        kind: i % 2 === 0 ? 'delivery.permanent-cancelled' : 'observability.event-write-failed',
        severity: i % 4 === 0 ? 'error' : 'warn',
        occurredAt: new Date(Date.now() - i * 1000).toISOString(),
        agentGroupId: `g${s % 3}`,
        sessionId: `sess_bench_${s}`,
        taskId: null,
        causationId: i > 0 ? `evt_bench_${s}_${i - 1}` : null,
        summary: 'bench seed',
        detail: {
          kind: i % 2 === 0 ? 'delivery.permanent-cancelled' : 'observability.event-write-failed',
          i,
        } as unknown as EventView['detail'],
      });
    }
  }
});

afterAll(() => {
  closeDb();
});

describe('snapshot generation performance', () => {
  test('collectRuntimeBoardSnapshotV2 (0 sessions, 200 events via loadEvents seam)', async ({ bench }) => {
    await bench('snapshot', () => {
      collectRuntimeBoardSnapshotV2({
        sessions: [],
        agentGroups: [],
        loadEvents: () => benchEvents,
      });
    }).run({ iterations: 100 });
  });
});
