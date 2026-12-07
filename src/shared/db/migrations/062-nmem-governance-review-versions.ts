import type { Migration } from './index.js';

export const migration062AddGovernanceReviewVersions: Migration = {
  version: 62,
  name: 'nmem-governance-review-versions',
  up(db) {
    db.exec(`
      ALTER TABLE nmem_governance_cases ADD COLUMN root_case_id TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN parent_case_id TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN revision_number INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE nmem_governance_cases ADD COLUMN review_status TEXT NOT NULL DEFAULT 'awaiting_decision'
        CHECK (review_status IN (
          'awaiting_decision',
          'revision_reason_pending',
          'revision_requested',
          'reopened',
          'superseded',
          'approved',
          'rejected'
        ));
      ALTER TABLE nmem_governance_cases ADD COLUMN review_reason TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN decided_by TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN decided_at TEXT;

      UPDATE nmem_governance_cases SET root_case_id = case_id WHERE root_case_id IS NULL;

      DROP INDEX IF EXISTS idx_nmem_governance_cases_task;
      CREATE INDEX IF NOT EXISTS idx_nmem_governance_cases_task
        ON nmem_governance_cases(source_task_id, revision_number DESC)
        WHERE source_task_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_nmem_governance_cases_root_version
        ON nmem_governance_cases(root_case_id, revision_number);
      CREATE INDEX IF NOT EXISTS idx_nmem_governance_cases_parent
        ON nmem_governance_cases(parent_case_id);
    `);
  },
};
