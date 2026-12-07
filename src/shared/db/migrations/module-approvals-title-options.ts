import type { Migration } from './index.js';

export const moduleApprovalsTitleOptions: Migration = {
  version: 7,
  name: 'pending-approvals-title-options',
  up(db) {
    const addIfMissing = (col: string, sql: string): void => {
      try {
        db.exec(sql);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('duplicate column') || msg.includes('already exists')) {
          return;
        }
        throw err;
      }
      void col;
    };

    addIfMissing('title', `ALTER TABLE pending_approvals ADD COLUMN title TEXT NOT NULL DEFAULT ''`);
    addIfMissing('options_json', `ALTER TABLE pending_approvals ADD COLUMN options_json TEXT NOT NULL DEFAULT '[]'`);
  },
};
