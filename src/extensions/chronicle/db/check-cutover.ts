import type { Database } from 'better-sqlite3';

import { snapshotById, writeAudit } from './audit.js';
import { addSuspects, applyCheckSuspectSchema, isTransientError, TIER_MANUAL } from './check-suspects.js';
import { nowIso } from './helpers.js';

const OLD_TABLES = [
  'check_records',
  'check_leases',
  'check_runs',
  'verify_requests',
  'finding_cases',
  'verify_target_retries',
  'auditor_runs',
  'auditor_coverage',
  'check_table_versions',
  'check_raised_requests',
  'member_settlements',
] as const;

const MIGRATION_ACTOR = 'chronicle-db-migrate';

function tableExists(db: Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function requeueFindingRequests(db: Database): number {
  if (!tableExists(db, 'finding_cases')) return 0;
  const rows = db
    .prepare(
      `SELECT q.id, q.question, q.source_fragment_ids, f.target_id FROM clarification_requests q
         JOIN finding_cases f ON f.id = CAST(json_extract(q.context, '$.finding_case_id') AS INTEGER)
        WHERE q.status IN ('open','asked') AND json_valid(q.context)`,
    )
    .all() as Array<{ id: number; question: string; source_fragment_ids: string; target_id: string }>;
  applyCheckSuspectSchema(db);
  const at = nowIso();
  for (const r of rows) {
    const sid = Number(r.target_id);
    if (!Number.isSafeInteger(sid) || sid <= 0) continue;
    const fragment = db.prepare('SELECT fragment_id FROM statements WHERE id = ?').get(sid) as
      { fragment_id: number } | undefined;
    addSuspects(db, [
      {
        source: 'rule',
        rule: `legacy_request:${r.id}`,
        tier: TIER_MANUAL,
        fragmentId: fragment?.fragment_id ?? null,
        statementIds: [sid],
        aspect: 'content',
        note: r.question.slice(0, 500),
      },
    ]);
    const before = snapshotById(db, 'clarification_requests', r.id);
    db.prepare(
      `UPDATE clarification_requests SET status = 'dismissed', resolved_at = ?, resolution_note = ? WHERE id = ?`,
    ).run(at, '旧核查发出的请求，切换时撤回，交新的系统核查重判', r.id);
    writeAudit(db, MIGRATION_ACTOR, {
      action: 'UPDATE',
      tableName: 'clarification_requests',
      rowId: String(r.id),
      reason: 'system check cutover: withdrawn from the user and handed to the new check as a suspect',
      oldValues: before,
      newValues: snapshotById(db, 'clarification_requests', r.id),
    });
  }
  return rows.length;
}

export function removeOldChecks(db: Database): string[] {
  const triggers = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'trigger'
        AND (name LIKE 'check\\_version\\_%' ESCAPE '\\' OR name LIKE 'check\\_raised\\_requests\\_%' ESCAPE '\\')`,
    )
    .all() as Array<{ name: string }>;
  const tables = OLD_TABLES.filter((t) => tableExists(db, t));
  if (triggers.length === 0 && tables.length === 0) return [];
  return db.transaction(() => {
    const requeued = requeueFindingRequests(db);
    for (const t of triggers) db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
    for (const t of tables) db.exec(`DROP TABLE IF EXISTS "${t}"`);
    return [
      `system check cutover: ${triggers.length} triggers and ${tables.length} tables dropped, ${requeued} open requests handed to the new check`,
    ];
  })();
}

const REJUDGED_KEY = 'check_context.rejudged_at';

/**
 * Runs once: fixes held at the first-batch gate, requests whose suspect came from an old-check request, and
 * suspects that failed only on model-channel errors go back to the proposer to be judged with the surrounding
 * conversation.
 */
export function rejudgeWithContext(db: Database): string[] {
  if (!tableExists(db, 'check_suspects') || !tableExists(db, 'check_switches')) return [];
  if (db.prepare('SELECT 1 FROM check_switches WHERE key = ?').get(REJUDGED_KEY)) return [];
  return db.transaction(() => {
    const at = nowIso();
    const held = db
      .prepare(
        `UPDATE check_suspects SET state = 'open', proposal = NULL, review = NULL, lease_until = NULL, next_try_at = NULL
          WHERE state = 'held'`,
      )
      .run().changes;
    const failed = (
      db.prepare(`SELECT id, error FROM check_suspects WHERE state = 'failed'`).all() as Array<{
        id: number;
        error: string | null;
      }>
    ).filter((r) => isTransientError(r.error ?? ''));
    for (const r of failed)
      db.prepare(
        `UPDATE check_suspects SET state = 'open', attempts = 0, error = NULL, next_try_at = NULL, settled_at = NULL,
                proposal = NULL, review = NULL WHERE id = ?`,
      ).run(r.id);
    const legacy = db
      .prepare(
        `SELECT s.id AS suspect, q.id AS request FROM check_suspects s
           JOIN clarification_requests q ON q.id = s.request_id
          WHERE s.state = 'asked' AND s.rule LIKE 'legacy\\_request:%' ESCAPE '\\' AND q.status IN ('open','asked')`,
      )
      .all() as Array<{ suspect: number; request: number }>;
    for (const r of legacy) {
      const before = snapshotById(db, 'clarification_requests', r.request);
      db.prepare(
        `UPDATE clarification_requests SET status = 'dismissed', resolved_at = ?, resolution_note = ? WHERE id = ?`,
      ).run(at, '题面沿用了旧核查的备注，撤回后带前后文重判', r.request);
      writeAudit(db, MIGRATION_ACTOR, {
        action: 'UPDATE',
        tableName: 'clarification_requests',
        rowId: String(r.request),
        reason: 'system check context: question worded from the old check withdrawn and judged again with context',
        oldValues: before,
        newValues: snapshotById(db, 'clarification_requests', r.request),
      });
      db.prepare(
        `UPDATE check_suspects SET state = 'open', proposal = NULL, review = NULL, request_id = NULL, settled_at = NULL,
                next_try_at = NULL WHERE id = ?`,
      ).run(r.suspect);
    }
    db.prepare(
      `INSERT INTO check_switches (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(REJUDGED_KEY, at, at, MIGRATION_ACTOR);
    if (held + failed.length + legacy.length === 0) return [];
    return [
      `system check context: ${held} held fixes, ${failed.length} rate-limited failures and ${legacy.length} old-worded requests sent back to be judged again`,
    ];
  })();
}
