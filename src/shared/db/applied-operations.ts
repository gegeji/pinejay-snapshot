import type Database from 'better-sqlite3';

export function alreadyApplied(centralDb: Database.Database, operationId: string): boolean {
  const row = centralDb.prepare(`SELECT 1 FROM applied_feedback_operations WHERE operation_id = ?`).get(operationId);
  return Boolean(row);
}

export function markApplied(centralDb: Database.Database, operationId: string, ts: string): void {
  centralDb
    .prepare(`INSERT INTO applied_feedback_operations (operation_id, applied_at) VALUES (?, ?)`)
    .run(operationId, ts);
}
