/**
 * Seed the central usage ledger (usage_turns) from chronicle.db's agent_traces
 * rows that carry token counts. Idempotent: a re-run inserts nothing. Run with
 * the host stopped; the central DB is a single-writer store.
 *
 * Usage:
 *   pnpm exec tsx scripts/backfill-usage-turns.ts            # dry run: scan + preview
 *   pnpm exec tsx scripts/backfill-usage-turns.ts --apply    # write into v2.db
 */
import Database from 'better-sqlite3';

import { CHRONICLE_DB_PATH } from '../src/shared/config.js';
import {
  backfillUsageTurnsFromAgentTraces,
  usageRowFromAgentTrace,
  type AgentTraceUsageSource,
} from '../src/shared/db/usage-turns.js';
import { acquireHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { openCentralDb } from './lib/central-db.js';

const APPLY = process.argv.includes('--apply');

function readTraces(): AgentTraceUsageSource[] {
  const chron = new Database(CHRONICLE_DB_PATH, { readonly: true });
  chron.pragma('busy_timeout = 10000');
  try {
    return chron
      .prepare(
        `SELECT turn_id, session_id, actor, created_at, completed_at, model_id,
                tokens_in, tokens_out, cost_usd, usage_json
         FROM agent_traces
         WHERE tokens_in IS NOT NULL
         ORDER BY created_at ASC`,
      )
      .all() as AgentTraceUsageSource[];
  } finally {
    chron.close();
  }
}

function main(): void {
  const maintenanceLease = APPLY ? acquireHostMaintenanceLease(process.cwd()) : null;
  try {
    const traces = readTraces();
    console.log(`Scanned ${traces.length} agent_traces row(s) with tokens_in.`);

    if (traces.length === 0) {
      console.log('Nothing to backfill.');
      return;
    }

    if (!APPLY) {
      const sample = traces.slice(0, 3).map(usageRowFromAgentTrace);
      console.log('Dry run — no writes. Sample mapped ledger rows:');
      console.log(JSON.stringify(sample, null, 2));
      console.log(`Re-run with --apply (host stopped) to write ${traces.length} row(s).`);
      return;
    }
    if (!maintenanceLease) throw new Error('Host maintenance lease is required for --apply');

    maintenanceLease.assertOwned();
    openCentralDb();
    maintenanceLease.assertOwned();
    const result = backfillUsageTurnsFromAgentTraces(traces);
    console.log(`Backfill applied: scanned=${result.scanned} inserted=${result.inserted} (rest already present).`);
  } finally {
    if (maintenanceLease && !maintenanceLease.release()) {
      throw new Error('Host maintenance lock ownership changed before release');
    }
  }
}

main();
