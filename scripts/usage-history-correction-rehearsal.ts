/**
 * Rehearse the historical usage correction (migration 123) on an OFFLINE COPY
 * of the central database and print a before/after report.
 *
 * It never opens the installation's live central database: the path must be
 * an existing file that is not `<DATA_DIR>/v2.db`. Take the copy with the
 * normal backup flow, then:
 *
 *   pnpm exec tsx scripts/usage-history-correction-rehearsal.ts --copy /path/to/v2-copy.db
 *   pnpm exec tsx scripts/usage-history-correction-rehearsal.ts --copy ... --since 2026-09-21
 *   pnpm exec tsx scripts/usage-history-correction-rehearsal.ts --copy ... --write
 *   pnpm exec tsx scripts/usage-history-correction-rehearsal.ts --copy ... --sessions-dir /path/to/v2-sessions
 *
 * Claude rows are corrected only where the session records show the cost-state
 * their totals continued from; `--sessions-dir` (default `<DATA_DIR>/v2-sessions`)
 * names the records, which are only read.
 * Without `--write` every change is rolled back after the report, leaving the
 * copy as it was. The report lists, per agent group, the turns, tokens and
 * cost before and after (all time and since `--since`), the per-day changes,
 * parent/child total mismatches, and whether rolling the correction back
 * restores the copy byte for byte at the row level.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import {
  correctUsageHistory,
  parentChildMismatches,
  rollbackUsageCorrection,
  usageTotalsByGroupDay,
  type UsageGroupDayTotal,
} from '../src/shared/db/usage-history-correction.js';
import { sessionRecordEvidence } from '../src/shared/db/usage-history-evidence.js';

class DryRunRollback extends Error {}

function valueAfter(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

function fingerprint(db: Database.Database): string {
  const hash = createHash('sha256');
  for (const row of db
    .prepare(
      `SELECT usage_uuid, model_id, tokens_in, tokens_out, cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated
         FROM usage_turns ORDER BY usage_uuid`,
    )
    .iterate()) {
    hash.update(JSON.stringify(row));
  }
  for (const row of db.prepare(`SELECT * FROM usage_turn_models ORDER BY usage_uuid, model_id`).iterate()) {
    hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
}

function byGroup(rows: UsageGroupDayTotal[], since: string | null) {
  const out: Record<string, { turns: number; tokens: number; costUsd: number }> = {};
  for (const row of rows) {
    if (since && row.day < since) continue;
    const entry = (out[row.agentGroupId] ??= { turns: 0, tokens: 0, costUsd: 0 });
    entry.turns += row.turns;
    entry.tokens += row.tokens;
    entry.costUsd += row.costUsd;
  }
  return out;
}

function main(): void {
  const copy = valueAfter('--copy');
  if (!copy) throw new Error('--copy <path to an offline copy of v2.db> is required');
  const resolved = fs.realpathSync(copy);
  const live = path.join(DATA_DIR, 'v2.db');
  if (fs.existsSync(live) && fs.realpathSync(live) === resolved) {
    throw new Error('refusing to run on the live central database; pass an offline copy');
  }
  const since = valueAfter('--since');
  const write = process.argv.includes('--write');
  const sessionsDir = valueAfter('--sessions-dir') ?? path.join(DATA_DIR, 'v2-sessions');
  const evidence = fs.existsSync(sessionsDir) ? sessionRecordEvidence(sessionsDir) : null;

  const db = new Database(resolved, { fileMustExist: true });
  try {
    const buildReport = () => {
      const beforePrint = fingerprint(db);
      const before = usageTotalsByGroupDay(db);
      const result = correctUsageHistory(db, { evidence });
      const after = usageTotalsByGroupDay(db);
      const mismatches = parentChildMismatches(db);
      const rerun = correctUsageHistory(db, { evidence });
      const afterPrint = fingerprint(db);

      db.exec('SAVEPOINT rollback_check');
      rollbackUsageCorrection(db);
      const rollbackRestores = result.alreadyCorrected === 0 ? fingerprint(db) === beforePrint : null;
      db.exec('ROLLBACK TO rollback_check');
      db.exec('RELEASE rollback_check');

      const changedDays = after
        .map((a) => {
          const b = before.find(
            (x) => x.agentGroupId === a.agentGroupId && x.day === a.day && x.provider === a.provider,
          );
          return { ...a, costBefore: b?.costUsd ?? 0, tokensBefore: b?.tokens ?? 0 };
        })
        .filter((d) => Math.abs(d.costBefore - d.costUsd) > 1e-9 || d.tokensBefore !== d.tokens);

      return {
        copy: resolved,
        sessionsDir: evidence ? sessionsDir : null,
        unreadableRecords: evidence?.unreadable?.() ?? [],
        result,
        idempotent: rerun.corrected === 0 && rerun.priced === 0 && afterPrint === fingerprint(db),
        rollbackRestoresOriginal: rollbackRestores,
        parentChildMismatches: mismatches.length,
        parentChildMismatchSample: mismatches.slice(0, 10),
        allTime: { before: byGroup(before, null), after: byGroup(after, null) },
        ...(since ? { since, window: { before: byGroup(before, since), after: byGroup(after, since) } } : {}),
        changedDays,
      };
    };
    const holder: { report?: ReturnType<typeof buildReport> } = {};
    try {
      db.transaction(() => {
        holder.report = buildReport();
        if (!write) throw new DryRunRollback();
      })();
    } catch (err) {
      if (!(err instanceof DryRunRollback)) throw err;
    }
    console.log(JSON.stringify({ written: write, ...holder.report }, null, 2));
  } finally {
    db.close();
  }
}

main();
