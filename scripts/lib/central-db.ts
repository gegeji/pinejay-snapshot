import path from 'node:path';

import type Database from 'better-sqlite3';

import { DATA_DIR, GROUPS_DIR } from '../../src/shared/config.js';
import { setCutoverWorkspaceRoot } from '../../src/shared/db/group-config-cutover.js';
import { initDb } from '../../src/shared/db/connection.js';
import { runMigrations } from '../../src/shared/db/migrations/index.js';

export function openCentralDb(options: { readonly?: boolean } = {}): Database.Database {
  const db = initDb(path.join(DATA_DIR, 'v2.db'), options);
  if (!options.readonly) {
    setCutoverWorkspaceRoot(GROUPS_DIR);
    runMigrations(db);
  }
  return db;
}
