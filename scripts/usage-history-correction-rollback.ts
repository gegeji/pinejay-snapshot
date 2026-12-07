/**
 * Roll back the historical usage correction (migration 123) on the
 * installation's central database: restore every row recorded in
 * `usage_turn_corrections` under a correction version to its original parent
 * values and child rows, then remove those correction records.
 *
 * Run with the Host STOPPED (the central DB is single-writer); --apply takes
 * the Host maintenance lease. Without --apply it only counts what would be
 * restored.
 *
 *   pnpm exec tsx scripts/usage-history-correction-rollback.ts             # dry run
 *   pnpm exec tsx scripts/usage-history-correction-rollback.ts --apply     # restore
 *   pnpm exec tsx scripts/usage-history-correction-rollback.ts --version 1 --apply
 *
 * The migration itself stays recorded as applied, so a restart does not
 * correct the rows again. To re-apply later, run the correction under a new
 * version with a new migration.
 */
import { acquireHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { rollbackUsageCorrection, USAGE_CORRECTION_VERSION } from '../src/shared/db/usage-history-correction.js';
import { openCentralDb } from './lib/central-db.js';

const APPLY = process.argv.includes('--apply');

function versionArg(): number {
  const index = process.argv.indexOf('--version');
  if (index === -1) return USAGE_CORRECTION_VERSION;
  const value = Number(process.argv[index + 1]);
  if (!Number.isInteger(value) || value <= 0) throw new Error('--version must be a positive integer');
  return value;
}

function main(): void {
  const version = versionArg();
  if (!APPLY) {
    const db = openCentralDb({ readonly: true });
    try {
      const exists = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_turn_corrections'`)
        .get();
      const rows = exists
        ? (db
            .prepare(`SELECT action, COUNT(*) AS n FROM usage_turn_corrections WHERE version = ? GROUP BY action`)
            .all(version) as Array<{ action: string; n: number }>)
        : [];
      console.log(JSON.stringify({ dryRun: true, version, wouldRestore: rows }, null, 2));
      console.log('Re-run with --apply (Host stopped, database backed up) to restore.');
    } finally {
      db.close();
    }
    return;
  }
  const lease = acquireHostMaintenanceLease(process.cwd());
  try {
    lease.assertOwned();
    const db = openCentralDb();
    try {
      lease.assertOwned();
      const restored = db.transaction(() => rollbackUsageCorrection(db, version))();
      console.log(JSON.stringify({ applied: true, version, restored }, null, 2));
    } finally {
      db.close();
    }
  } finally {
    if (!lease.release()) throw new Error('Host maintenance lock ownership changed before release');
  }
}

main();
