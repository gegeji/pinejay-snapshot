import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration131AddIssueInspectionModel: Migration = {
  version: 131,
  name: 'issue-inspection-model',
  up(db: Database.Database) {
    const columns = db.prepare('PRAGMA table_info(issue_inspections)').all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === 'model')) return;
    db.exec('ALTER TABLE issue_inspections ADD COLUMN model TEXT');
  },
};
