#!/usr/bin/env tsx
/**
 * Collapse the backlog of `observability.event-write-failed` rows: rows are
 * grouped by (UTC hour of occurred_at, originalKind), and a group of more than
 * one row becomes one summary row (aggregated: true, count, windowStart,
 * windowEnd) in one transaction. Single rows and rows without a string
 * `originalKind` are left in place. Existing rows are never updated.
 *
 * Runs read-only unless --apply is passed. Run with the host stopped; the
 * central DB is a single-writer store.
 *
 * Usage:
 *   pnpm exec tsx scripts/cleanup-event-write-failed.ts             # dry run (default)
 *   pnpm exec tsx scripts/cleanup-event-write-failed.ts --dry-run   # dry run (explicit)
 *   pnpm exec tsx scripts/cleanup-event-write-failed.ts --apply     # write (host stopped)
 */
import path from 'node:path';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { closeDb } from '../src/shared/db/connection.js';
import type { RuntimeEventSeverity } from '../src/shared/contracts/shared/runtime-event-kinds.js';
import { newId } from '../src/shared/contracts/shared/ids.js';
import { openCentralDb } from './lib/central-db.js';

const KIND = 'observability.event-write-failed';

const SEVERITY_RANK: Record<RuntimeEventSeverity, number> = { info: 0, warn: 1, error: 2, critical: 3 };

interface RawRow {
  id: string;
  occurred_at: string;
  severity: RuntimeEventSeverity;
  agent_group_id: string | null;
  session_id: string | null;
  detail_json: string;
}

interface Group {
  bucket: string;
  originalKind: string;
  rows: RawRow[];
}

function hourBucketStart(iso: string): string {
  const d = new Date(iso);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

function parseOriginalKind(detailJson: string): string | null {
  try {
    const parsed = JSON.parse(detailJson) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      'originalKind' in parsed &&
      typeof (parsed as { originalKind?: unknown }).originalKind === 'string'
    ) {
      return (parsed as { originalKind: string }).originalKind;
    }
    return null;
  } catch {
    return null;
  }
}

function parseError(detailJson: string): string {
  try {
    const parsed = JSON.parse(detailJson) as { error?: unknown };
    return typeof parsed.error === 'string' ? parsed.error : '(no error field)';
  } catch {
    return '(unparseable detail_json)';
  }
}

interface GroupResult {
  groups: Group[];
  skipped: RawRow[];
  singletons: number;
}

export function groupEventWriteFailedRows(db: Database.Database): GroupResult {
  const rows = db
    .prepare(
      `SELECT id, occurred_at, severity, agent_group_id, session_id, detail_json
       FROM runtime_events WHERE kind = ? ORDER BY occurred_at ASC`,
    )
    .all(KIND) as RawRow[];

  const byKey = new Map<string, Group>();
  const skipped: RawRow[] = [];

  for (const row of rows) {
    const originalKind = parseOriginalKind(row.detail_json);
    if (originalKind === null) {
      skipped.push(row);
      continue;
    }
    const bucket = hourBucketStart(row.occurred_at);
    const key = `${bucket}\0${originalKind}`;
    let group = byKey.get(key);
    if (!group) {
      group = { bucket, originalKind, rows: [] };
      byKey.set(key, group);
    }
    group.rows.push(row);
  }

  const groups: Group[] = [];
  let singletons = 0;
  for (const group of byKey.values()) {
    if (group.rows.length > 1) groups.push(group);
    else singletons++;
  }

  return { groups, skipped, singletons };
}

function maxSeverity(rows: RawRow[]): RuntimeEventSeverity {
  let best: RuntimeEventSeverity = 'info';
  for (const row of rows) {
    if (SEVERITY_RANK[row.severity] > SEVERITY_RANK[best]) best = row.severity;
  }
  return best;
}

function buildSummaryRow(group: Group): {
  id: string;
  kind: string;
  severity: RuntimeEventSeverity;
  occurred_at: string;
  agent_group_id: string | null;
  session_id: string | null;
  task_id: null;
  causation_id: null;
  summary: string;
  detail_json: string;
  created_at: string;
} {
  const sorted = group.rows;
  const last = sorted[sorted.length - 1]!;
  const windowEnd = last.occurred_at;
  return {
    id: newId('evt'),
    kind: KIND,
    severity: maxSeverity(group.rows),
    occurred_at: windowEnd,
    agent_group_id: last.agent_group_id,
    session_id: last.session_id,
    task_id: null,
    causation_id: null,
    summary: `event write failed: ${group.originalKind} (${group.rows.length}x in window, backfilled)`,
    detail_json: JSON.stringify({
      kind: KIND,
      originalKind: group.originalKind,
      aggregated: true,
      count: group.rows.length,
      windowStart: group.bucket,
      windowEnd,
      error: parseError(last.detail_json),
    }),
    created_at: new Date().toISOString(),
  };
}

export function applyEventWriteFailedCleanup(db: Database.Database, groups: Group[]): number {
  const insert = db.prepare(
    `INSERT INTO runtime_events (
        id, kind, severity, occurred_at,
        agent_group_id, session_id, task_id, causation_id,
        summary, detail_json, created_at
      ) VALUES (
        @id, @kind, @severity, @occurred_at,
        @agent_group_id, @session_id, @task_id, @causation_id,
        @summary, @detail_json, @created_at
      )`,
  );
  const del = db.prepare(`DELETE FROM runtime_events WHERE id = ?`);

  let deleted = 0;
  db.transaction(() => {
    for (const group of groups) {
      insert.run(buildSummaryRow(group));
      for (const row of group.rows) {
        del.run(row.id);
        deleted++;
      }
    }
  })();
  return deleted;
}

function main(): void {
  const apply = process.argv.includes('--apply');

  const db = apply ? openCentralDb() : openCentralDbReadOnly();
  try {
    const before = (db.prepare(`SELECT COUNT(*) AS n FROM runtime_events WHERE kind = ?`).get(KIND) as { n: number }).n;

    const { groups, skipped, singletons } = groupEventWriteFailedRows(db);
    const rowsToDelete = groups.reduce((sum, g) => sum + g.rows.length, 0);
    const after = before - rowsToDelete + groups.length;

    console.log(`observability.event-write-failed rows before: ${before}`);
    console.log(`Groups with >1 row (will collapse): ${groups.length}`);
    console.log(`Rows those groups contain (will be deleted): ${rowsToDelete}`);
    console.log(`Singleton groups (left untouched): ${singletons}`);
    console.log(`Rows skipped — unparseable/missing originalKind (left untouched): ${skipped.length}`);
    console.log(`Projected rows after collapse: ${after}`);

    if (!apply) {
      console.log('\nDRY RUN — no writes. Pass --apply (with the host stopped) to collapse for real.');
      const sample = groups.slice(0, 3).map((g) => ({
        originalKind: g.originalKind,
        windowStart: g.bucket,
        rowCount: g.rows.length,
      }));
      if (sample.length > 0) console.log('Sample groups:', JSON.stringify(sample, null, 2));
      return;
    }

    const deleted = applyEventWriteFailedCleanup(db, groups);
    const actualAfter = (
      db.prepare(`SELECT COUNT(*) AS n FROM runtime_events WHERE kind = ?`).get(KIND) as { n: number }
    ).n;
    console.log(`\nApplied. Deleted ${deleted} raw row(s), inserted ${groups.length} summary row(s).`);
    console.log(`observability.event-write-failed rows after: ${actualAfter}`);
  } finally {
    if (apply) closeDb();
    else db.close();
  }
}

function openCentralDbReadOnly(): Database.Database {
  const db = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  db.pragma('busy_timeout = 5000');
  return db;
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
