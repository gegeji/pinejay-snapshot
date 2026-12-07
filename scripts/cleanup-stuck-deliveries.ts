#!/usr/bin/env tsx
import fs from 'node:fs';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { initDb, closeDb } from '../src/shared/db/connection.js';
import { getActiveSessions } from '../src/shared/db/sessions.js';
import { MAX_DELIVERY_ATTEMPTS } from '../src/core/delivery/delivery.js';
import { inboundDbPath } from '../src/core/session/session-manager.js';

const LAST_ERROR_HARD_LIMIT = 500;

interface CleanupReport {
  sessionId: string;
  cancelledCount: number;
  sampleReasons: string[];
}

interface RetryingZombie {
  message_out_id: string;
  attempts: number;
  last_error: string | null;
}

function clampLastError(prefix: string, original: string | null): string {
  const combined = `${prefix}${original ?? ''}`;
  return combined.length <= LAST_ERROR_HARD_LIMIT ? combined : combined.slice(0, LAST_ERROR_HARD_LIMIT);
}

export function cleanupSessionInboundDb(
  sessionId: string,
  inboundPath: string,
  maxAttempts: number = MAX_DELIVERY_ATTEMPTS,
): CleanupReport | null {
  if (!fs.existsSync(inboundPath)) return null;
  const db = new Database(inboundPath);
  try {
    db.pragma('journal_mode = DELETE');
    db.pragma('busy_timeout = 5000');

    let zombies: RetryingZombie[] = [];
    try {
      zombies = db
        .prepare(
          `SELECT message_out_id, attempts, last_error
           FROM delivered
           WHERE status = 'retrying' AND attempts > ?`,
        )
        .all(maxAttempts) as RetryingZombie[];
    } catch (err) {
      if (err instanceof Error && /no such table/i.test(err.message)) {
        return { sessionId, cancelledCount: 0, sampleReasons: [] };
      }
      throw err;
    }

    if (zombies.length === 0) {
      return { sessionId, cancelledCount: 0, sampleReasons: [] };
    }

    const update = db.prepare(
      `UPDATE delivered
       SET status = 'cancelled',
           last_attempt_at = datetime('now'),
           last_error = ?,
           next_attempt_at = NULL
       WHERE message_out_id = ?`,
    );

    let cancelled = 0;
    db.transaction(() => {
      for (const row of zombies) {
        const newError = clampLastError('zombie-cleanup: ', row.last_error);
        const res = update.run(newError, row.message_out_id);
        if ((res.changes ?? 0) > 0) cancelled++;
      }
    })();

    return {
      sessionId,
      cancelledCount: cancelled,
      sampleReasons: zombies.slice(0, 3).map((z) => z.last_error ?? '(no last_error)'),
    };
  } finally {
    db.close();
  }
}

function formatReport(report: CleanupReport): string {
  const sample = report.sampleReasons.length > 0 ? ` sample=${JSON.stringify(report.sampleReasons)}` : '';
  return `[${report.sessionId}] cancelled=${report.cancelledCount}${sample}`;
}

async function main(): Promise<void> {
  const centralDbPath = `${DATA_DIR}/v2.db`;
  initDb(centralDbPath);
  try {
    const sessions = getActiveSessions();
    console.log(`Scanning ${sessions.length} active session(s) for stuck deliveries...`);
    let totalCancelled = 0;
    let nonzeroSessions = 0;

    for (const session of sessions) {
      const inboundPath = inboundDbPath(session.agent_group_id, session.id);
      try {
        const report = cleanupSessionInboundDb(session.id, inboundPath);
        if (!report) {
          console.log(`[${session.id}] inbound.db missing — skipped`);
          continue;
        }
        if (report.cancelledCount > 0) {
          console.log(formatReport(report));
          totalCancelled += report.cancelledCount;
          nonzeroSessions++;
        }
      } catch (err) {
        console.error(`[${session.id}] cleanup failed`, err instanceof Error ? err.message : err);
      }
    }

    console.log(`\nDone. cancelled=${totalCancelled} across ${nonzeroSessions} session(s).`);
  } finally {
    closeDb();
  }
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
