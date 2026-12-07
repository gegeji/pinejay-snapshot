import type { Migration } from './index.js';
export const migration108AddGovernanceFailureMessages: Migration = {
  version: 108,
  name: 'nmem-governance-messages',
  up(db) {
    db.exec(`ALTER TABLE nmem_governance_cases ADD COLUMN delivery_failure_json TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN execution_failure_json TEXT;
      ALTER TABLE nmem_governance_cases ADD COLUMN review_reason_message_json TEXT;`);
  },
};
