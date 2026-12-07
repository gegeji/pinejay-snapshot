#!/usr/bin/env tsx
/**
 * Skip pending email that should never be summarized.
 *
 *   pnpm exec tsx scripts/email-skip.ts --before <ISO time> --reason <text> --actor <id> [--dry-run]
 *
 * Only rows still pending (disposition IS NULL) and received strictly before
 * the cutoff change. A dry run prints the count, received-time range and id
 * range per account and writes nothing. A real run marks those rows
 * `skipped` in one feed.db transaction, then records an `email.items-skipped`
 * audit event in the central DB.
 *
 * Safe while the Host runs: both databases are in WAL mode, the skip takes the
 * feed.db write lock up front with a busy timeout, and the Host only reads the
 * pending set at its next digest window. The script never applies migrations;
 * it refuses to run until the Host has added the disposition columns.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { recordAuditEvent } from '../src/shared/db/audit-events.js';
import { closeDb, initDb } from '../src/shared/db/connection.js';
import {
  assertEmailDispositionSchema,
  normalizeEmailSkipCutoff,
  previewPendingEmailsBefore,
  skipPendingEmailsBefore,
  type PendingBeforeSummary,
} from '../src/extensions/email/skip-backlog.js';

export interface EmailSkipArgs {
  cutoff: string;
  reason: string;
  actor: string;
  dryRun: boolean;
}

const USAGE = 'Usage: email-skip.ts --before <ISO time> --reason <text> --actor <id> [--dry-run]';

export function parseEmailSkipArgs(argv: string[]): EmailSkipArgs {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (flag !== '--before' && flag !== '--reason' && flag !== '--actor')
      throw new Error(`Unknown argument ${flag}\n${USAGE}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (values.has(flag)) throw new Error(`${flag} given twice`);
    values.set(flag, value);
    index += 1;
  }
  const before = values.get('--before');
  const reason = values.get('--reason')?.trim();
  const actor = values.get('--actor')?.trim();
  if (!before || !reason || !actor) throw new Error(USAGE);
  return { cutoff: normalizeEmailSkipCutoff(before), reason, actor, dryRun };
}

export function formatPendingBeforeSummary(summary: PendingBeforeSummary): string {
  const lines = [`Pending emails received before ${summary.cutoff}: ${summary.count}`];
  for (const account of summary.accounts)
    lines.push(
      `  ${account.account}: ${account.count} (received ${account.oldestReceivedAt} .. ${account.newestReceivedAt}, id ${account.minId}..${account.maxId})`,
    );
  return lines.join('\n');
}

export interface EmailSkipPaths {
  feedDbPath: string;
  centralDbPath: string;
}

export function runEmailSkip(args: EmailSkipArgs, paths: EmailSkipPaths, now: Date = new Date()): string {
  const feedDb = new Database(paths.feedDbPath, { fileMustExist: true, readonly: args.dryRun });
  try {
    feedDb.pragma('busy_timeout = 5000');
    assertEmailDispositionSchema(feedDb);
    if (args.dryRun) return `[dry run] ${formatPendingBeforeSummary(previewPendingEmailsBefore(feedDb, args.cutoff))}`;

    const result = skipPendingEmailsBefore(feedDb, {
      cutoff: args.cutoff,
      reason: args.reason,
      actor: args.actor,
      at: now.toISOString(),
    });
    const report = `Skipped ${result.skipped}. ${formatPendingBeforeSummary(result)}`;
    if (result.skipped === 0) return report;

    initDb(paths.centralDbPath);
    try {
      recordAuditEvent({
        actorKind: 'user',
        actorId: args.actor,
        action: 'email.items-skipped',
        status: 'succeeded',
        targetKind: 'email_items',
        targetPath: paths.feedDbPath,
        summary: `Skipped ${result.skipped} pending emails received before ${result.cutoff}: ${args.reason}`,
        metadata: {
          cutoff: result.cutoff,
          count: result.skipped,
          minId: result.minId,
          maxId: result.maxId,
          reason: args.reason,
          dispositionAt: result.dispositionAt,
          accounts: result.accounts,
        },
        timestamp: result.dispositionAt,
      });
    } catch (error) {
      throw new Error(`Skip committed but the audit event failed: ${JSON.stringify(result)}`, { cause: error });
    } finally {
      closeDb();
    }
    return report;
  } finally {
    feedDb.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseEmailSkipArgs(process.argv.slice(2));
    console.log(
      runEmailSkip(args, {
        feedDbPath: path.join(DATA_DIR, 'feed.db'),
        centralDbPath: path.join(DATA_DIR, 'v2.db'),
      }),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
