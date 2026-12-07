import type { Database } from 'better-sqlite3';

import { nowIso } from './helpers.js';

export const USER_FACTS_SQL = `
CREATE TABLE IF NOT EXISTS clarification_user_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('answered','closed')),
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_clarification_user_facts_request ON clarification_user_facts(request_id, kind);
`;

export function applyUserFactSchema(db: Database): void {
  db.exec(USER_FACTS_SQL);
}

export function recordUserFact(db: Database, requestId: number, kind: 'answered' | 'closed'): void {
  db.prepare('INSERT INTO clarification_user_facts (request_id, kind, recorded_at) VALUES (?, ?, ?)').run(
    requestId,
    kind,
    nowIso(),
  );
}

export function userHandledRequest(db: Database, requestId: number): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM clarification_user_facts WHERE request_id = ? AND kind IN ('answered','closed') LIMIT 1`)
      .get(requestId) !== undefined
  );
}
