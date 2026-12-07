import type { Migration } from './index.js';

export const migration024CreateAppliedFeedbackOperations: Migration = {
  version: 24,
  name: 'applied-feedback-operations',
  up(db) {
    db.exec(`
      CREATE TABLE applied_feedback_operations (
        operation_id TEXT PRIMARY KEY,
        applied_at   TEXT NOT NULL
      );
    `);
  },
};
