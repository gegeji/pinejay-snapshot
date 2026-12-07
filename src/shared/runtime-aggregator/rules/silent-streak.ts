import type { AggregatorRule } from '../rule.js';
import { detectStreak } from './detect-streak.js';

interface SilentDetail {
  seriesId: string | null;
  empty: boolean;
}

export const silentStreakRule: AggregatorRule = {
  name: 'silent-streak',
  detect(db, now) {
    return detectStreak(
      db,
      {
        kind: 'aggregator.silent-streak',
        severity: 'warn',
        label: 'silent',
        dedupeKeyPrefix: 'silent-streak',
        matches: (detail) => (detail as SilentDetail).empty,
      },
      now,
    );
  },
};
