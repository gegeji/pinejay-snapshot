import type { Migration } from './index.js';

export const migration063AddGovernanceExecutionReceipts: Migration = {
  version: 63,
  name: '063-nmem-governance-execution-receipts',
  up(db) {
    db.exec(`
      ALTER TABLE nmem_governance_cases
        ADD COLUMN execution_status TEXT NOT NULL DEFAULT 'not_started'
          CHECK (execution_status IN ('not_started', 'applying', 'applied', 'partial_failed', 'blocked', 'unknown'));
      ALTER TABLE nmem_governance_cases ADD COLUMN operations_total INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE nmem_governance_cases ADD COLUMN operations_applied INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE nmem_governance_cases ADD COLUMN execution_receipts_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE nmem_governance_cases ADD COLUMN execution_error TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN execution_started_at TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN execution_completed_at TEXT;

      UPDATE nmem_governance_cases
      SET execution_status = 'unknown',
          operations_total = json_array_length(json_extract(case_json, '$.operations'))
      WHERE review_status = 'approved';

      UPDATE nmem_governance_cases
      SET operations_total = json_array_length(json_extract(case_json, '$.operations'))
      WHERE review_status <> 'approved';
    `);
  },
};
