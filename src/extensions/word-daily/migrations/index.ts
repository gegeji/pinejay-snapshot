import type { Migration } from '../../../shared/db/migrations/index.js';
import { migration116CreateWordDailyPushes } from './116-word-daily-pushes.js';
import { migration141CreateWordbankBackfillState } from './141-wordbank-backfill.js';

export const centralMigrations: readonly Migration[] = Object.freeze([
  migration116CreateWordDailyPushes,
  migration141CreateWordbankBackfillState,
]);
