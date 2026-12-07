import type { Migration } from './index.js';
export const migration126CreateIssueInspectionCoverage: Migration = {
  version: 126,
  name: 'issue-inspection-coverage',
  up(db) {
    db.exec(`CREATE TABLE issue_inspection_coverage (
      inspection_id TEXT NOT NULL REFERENCES issue_inspections(id), issue_key TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL, PRIMARY KEY (inspection_id, issue_key)
    );
    CREATE INDEX issue_inspection_coverage_issue ON issue_inspection_coverage(issue_key);`);
  },
};
