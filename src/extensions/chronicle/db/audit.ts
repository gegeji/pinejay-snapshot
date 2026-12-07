import type { Database } from 'better-sqlite3';

import { nowIso } from './helpers.js';
import type { ChronicleAction } from './types.js';

export interface AuditWrite {
  action: ChronicleAction;
  tableName: string;
  rowId: string;
  reason?: string | null;
  oldValues?: string | null;
  newValues?: string | null;
}

export function writeAudit(db: Database, actor: string, w: AuditWrite): void {
  // better-sqlite3 strips the $/:/@ prefix from named-param keys before
  // matching to the JS object — so the SQL uses $timestamp but the JS key
  // is "timestamp" without prefix. See better_sqlite3.cpp:833 (`name + 1`).
  db.prepare(
    `INSERT INTO audit_log (timestamp, actor, action, table_name, row_id, reason, old_values, new_values)
     VALUES ($timestamp, $actor, $action, $table_name, $row_id, $reason, $old_values, $new_values)`,
  ).run({
    timestamp: nowIso(),
    actor: actor,
    action: w.action,
    table_name: w.tableName,
    row_id: w.rowId,
    reason: w.reason ?? null,
    old_values: w.oldValues ?? null,
    new_values: w.newValues ?? null,
  });
}

export function snapshot(
  db: Database,
  tableName: string,
  where: string,
  params: Record<string, unknown> = {},
): string | null {
  const stmt = db.prepare(`SELECT * FROM ${tableName} WHERE ${where} LIMIT 1`);
  const row = stmt.get(params) as Record<string, unknown> | undefined;
  if (!row) return null;
  return JSON.stringify(row);
}

export function snapshotById(db: Database, tableName: string, id: number | string): string | null {
  return snapshot(db, tableName, 'id = $id', { id });
}

export function jval(v: string | null | undefined): unknown {
  if (v === null || v === undefined || v === '' || v === 'NULL') return null;
  return v;
}
