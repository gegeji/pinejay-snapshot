import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration106RetireVerificationEffectsAndExtendCuratorAge: Migration = {
  version: 106,
  name: 'review-hermes-guards',
  up(db: Database.Database) {
    const now = new Date().toISOString();
    const lingering = db
      .prepare(
        `SELECT id, run_id, payload_json FROM review_effects
         WHERE kind = 'verification' AND status IN ('pending', 'running', 'failed')`,
      )
      .all() as Array<{ id: string; run_id: string; payload_json: string | null }>;
    const closeEffect = db.prepare(
      `UPDATE review_effects
       SET status = 'succeeded', payload_json = ?, last_error = NULL, updated_at = ?
       WHERE id = ?`,
    );
    const heldRunIds = new Set<string>();
    for (const effect of lingering) {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(effect.payload_json ?? '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
      } catch {}
      closeEffect.run(JSON.stringify({ ...payload, outcome: 'retired' }), now, effect.id);
      heldRunIds.add(effect.run_id);
    }

    const readRun = db.prepare(`SELECT session_id, snapshot_seq, status FROM review_runs WHERE id = ?`);
    const hasUndecidedChange = db.prepare(
      `SELECT 1 FROM review_changes WHERE run_id = ? AND state IN ('proposed', 'pending_approval') LIMIT 1`,
    );
    const advanceApplication = db.prepare(
      `UPDATE sessions SET review_applied_seq = ?
       WHERE id = ? AND (review_applied_seq IS NULL OR review_applied_seq < ?)`,
    );
    for (const runId of heldRunIds) {
      const run = readRun.get(runId) as { session_id: string; snapshot_seq: number; status: string } | undefined;
      if (!run || run.status !== 'settled' || hasUndecidedChange.get(runId)) continue;
      advanceApplication.run(run.snapshot_seq, run.session_id, run.snapshot_seq);
    }

    db.prepare(`UPDATE agent_groups SET curator_drop_age_days = 90 WHERE curator_drop_age_days = 30`).run();
  },
};
