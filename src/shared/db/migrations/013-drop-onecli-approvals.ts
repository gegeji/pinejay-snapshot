import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration013DeleteOnecliCredentialApprovals: Migration = {
  version: 13,
  name: 'drop-onecli-approvals',
  up: (db: Database.Database) => {
    db.prepare("DELETE FROM pending_approvals WHERE action = 'onecli_credential'").run();
  },
};
