import type { Migration } from '../../../shared/db/migrations/index.js';

export const RETIRED_REVIEW_COLUMNS = [
  'review_write_approval_enabled',
  'review_notify_enabled',
  'skill_manage_enabled',
  'review_fork_idle_seconds',
  'review_fork_timeout_seconds',
  'review_fork_max_iterations',
  'review_fork_max_patch_lines',
  'review_fork_max_tokens',
  'review_snapshot_retention_days',
] as const;

export const migration119DropRetiredReviewSwitches: Migration = {
  version: 119,
  name: 'drop-retired-review-switches',
  up(db) {
    const present = new Set(
      (db.prepare(`SELECT name FROM pragma_table_info('agent_groups')`).all() as { name: string }[]).map(
        (row) => row.name,
      ),
    );
    for (const column of RETIRED_REVIEW_COLUMNS) {
      if (present.has(column)) db.exec(`ALTER TABLE agent_groups DROP COLUMN ${column}`);
    }
  },
};
