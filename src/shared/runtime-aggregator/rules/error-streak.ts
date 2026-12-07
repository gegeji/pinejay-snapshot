import type { AggregatorRule } from '../rule.js';
import { detectStreak } from './detect-streak.js';

export const errorStreakRule: AggregatorRule = {
  name: 'error-streak',
  detect(db, now) {
    const errorTaskIds = new Set<string>(
      (
        db
          .prepare<[]>(
            `SELECT DISTINCT task_id FROM runtime_events
            WHERE severity IN ('error', 'critical') AND task_id IS NOT NULL
              AND kind IN ('container.exited', 'schedule.task-failed-after-max-retries')`,
          )
          .all() as Array<{ task_id: string }>
      ).map((r) => r.task_id),
    );

    return detectStreak(
      db,
      {
        kind: 'aggregator.error-streak',
        severity: 'error',
        label: 'error',
        dedupeKeyPrefix: 'error-streak',
        matches: (detail, taskId) =>
          detail.outcomeStatus === 'failed' || (detail.outcomeStatus === undefined && errorTaskIds.has(taskId)),
      },
      now,
    );
  },
};
