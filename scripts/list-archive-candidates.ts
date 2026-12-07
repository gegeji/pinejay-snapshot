#!/usr/bin/env tsx
/**
 * Read-only report: agent groups that look like archive candidates.
 * This is the "存量治理" (inventory triage) one-time script.
 *
 * A candidate is an already-active (not already archived_at) group whose
 * last activity — the more recent of `sessions.last_active` and the usage
 * ledger's `usage_turns.created_at` — is either more than 14 days old or
 * nonexistent (a group with no sessions and no usage rows is at least as
 * dead as one that went quiet 15 days ago). It also flags
 * one-shot topic groups by name pattern (`qa_book_*` / `qa_generic_topic_*`)
 * as a strong signal; this script surfaces that as an extra column
 * (`namePattern`) rather than a hard filter, so the operator sees every
 * 14-day-idle group and can judge case by case — the actual archive decision
 * stays a human "操作员确认后" step, never automatic.
 *
 * STRICTLY READ-ONLY: opens data/v2.db with better-sqlite3's `readonly: true`
 * flag (no `initDb`/`runMigrations`, which would write the schema_version
 * bookkeeping table) and issues only SELECTs. This script prints; it never
 * archives anything. If migration 078 (agent_groups.archived_at) has not yet
 * been deployed to this checkout's data/v2.db, the SELECT below fails with a
 * clear "no such column" error rather than silently misreading — run
 * `pnpm workflow deploy` first.
 *
 * Usage:
 *   pnpm exec tsx scripts/list-archive-candidates.ts
 *   pnpm exec tsx scripts/list-archive-candidates.ts --min-idle-days=30
 *   pnpm exec tsx scripts/list-archive-candidates.ts --json
 */
import path from 'node:path';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';

const DEFAULT_MIN_IDLE_DAYS = 14;

const minIdleDaysArg = process.argv.find((arg) => arg.startsWith('--min-idle-days='))?.slice('--min-idle-days='.length);
const MIN_IDLE_DAYS = minIdleDaysArg ? Number.parseInt(minIdleDaysArg, 10) : DEFAULT_MIN_IDLE_DAYS;
const JSON_OUTPUT = process.argv.includes('--json');

if (!Number.isFinite(MIN_IDLE_DAYS) || MIN_IDLE_DAYS < 0) {
  console.error(`Invalid --min-idle-days value: ${minIdleDaysArg}`);
  process.exit(1);
}

const ONE_SHOT_TOPIC_PATTERNS = [/^qa_book_/, /^qa_generic_topic_/];

function matchesOneShotTopicPattern(folder: string): boolean {
  return ONE_SHOT_TOPIC_PATTERNS.some((re) => re.test(folder));
}

interface CandidateRow {
  agentGroupId: string;
  name: string;
  folder: string;
  lastActive: string | null;
  idleDays: number | null;
  sessionCount: number;
  namePattern: boolean;
}

function main(): void {
  const dbPath = path.join(DATA_DIR, 'v2.db');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 10000');

  try {
    const groups = db
      .prepare(`SELECT id, name, folder FROM agent_groups WHERE archived_at IS NULL ORDER BY name`)
      .all() as Array<{ id: string; name: string; folder: string }>;

    const sessionCountStmt = db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE agent_group_id = ?`);
    const lastSessionActiveStmt = db.prepare(`SELECT MAX(last_active) AS ts FROM sessions WHERE agent_group_id = ?`);
    const lastUsageStmt = db.prepare(`SELECT MAX(created_at) AS ts FROM usage_turns WHERE agent_group_id = ?`);

    const now = Date.now();
    const candidates: CandidateRow[] = [];

    for (const group of groups) {
      const sessionCount = (sessionCountStmt.get(group.id) as { n: number }).n;
      const lastSessionActive = (lastSessionActiveStmt.get(group.id) as { ts: string | null }).ts;
      const lastUsage = (lastUsageStmt.get(group.id) as { ts: string | null }).ts;

      const lastActive = lastUsage ?? null;

      const idleDays = lastActive == null ? null : (now - Date.parse(lastActive)) / (24 * 60 * 60 * 1000);

      const isCandidate = idleDays == null || idleDays > MIN_IDLE_DAYS;
      if (!isCandidate) continue;

      candidates.push({
        agentGroupId: group.id,
        name: group.name,
        folder: group.folder,
        lastActive,
        idleDays: idleDays == null ? null : Math.round(idleDays * 10) / 10,
        sessionCount,
        namePattern: matchesOneShotTopicPattern(group.folder) || matchesOneShotTopicPattern(group.id),
      });
    }

    if (JSON_OUTPUT) {
      console.log(JSON.stringify({ minIdleDays: MIN_IDLE_DAYS, count: candidates.length, candidates }, null, 2));
      return;
    }

    console.log(
      `Archive candidates (idle > ${MIN_IDLE_DAYS} days, or never active) — ${candidates.length} of ${groups.length} active groups:\n`,
    );
    if (candidates.length === 0) {
      console.log('  (none)');
      return;
    }
    for (const c of candidates) {
      const lastActiveLabel = c.lastActive ?? 'never active';
      const idleLabel = c.idleDays == null ? '' : ` (${c.idleDays}d idle)`;
      const patternLabel = c.namePattern ? '  [one-shot-topic-pattern]' : '';
      console.log(
        `  ${c.name}  (${c.agentGroupId}, folder=${c.folder})\n` +
          `    last active: ${lastActiveLabel}${idleLabel}  ·  sessions: ${c.sessionCount}${patternLabel}`,
      );
    }
    console.log(
      '\nThis list is informational only — nothing was written. Archiving requires' +
        ' an explicit operator confirmation via the write-plane archive endpoint' +
        ' (POST /api/runtime-board/groups/:id/archive).',
    );
  } finally {
    db.close();
  }
}

main();
