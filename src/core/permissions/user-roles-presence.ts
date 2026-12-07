import type Database from 'better-sqlite3';

import { hasTable } from '../../shared/db/connection.js';
import { log } from '../../shared/log.js';

let presentDb: Database.Database | null = null;
const warnedGates = new Set<string>();

export function assertUserRolesTablePresent(db: Database.Database, gateName: string): boolean {
  if (presentDb === db) return true;
  if (hasTable(db, 'user_roles')) {
    presentDb = db;
    return true;
  }
  if (!warnedGates.has(gateName)) {
    warnedGates.add(gateName);
    log.warn(`${gateName}: user_roles table missing — denying. Run migrations / finish setup to enable.`);
  }
  return false;
}
