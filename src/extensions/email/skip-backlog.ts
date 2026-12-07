import type Database from 'better-sqlite3';

export interface PendingBeforeAccountSummary {
  account: string;
  count: number;
  oldestReceivedAt: string;
  newestReceivedAt: string;
  minId: number;
  maxId: number;
}

export interface PendingBeforeSummary {
  cutoff: string;
  count: number;
  minId: number | null;
  maxId: number | null;
  accounts: PendingBeforeAccountSummary[];
}

export interface SkipPendingEmailsInput {
  cutoff: string;
  reason: string;
  actor: string;
  at: string;
}

export interface SkipPendingEmailsResult extends PendingBeforeSummary {
  skipped: number;
  dispositionAt: string;
}

export function normalizeEmailSkipCutoff(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`Invalid cutoff time: ${value}`);
  return new Date(ms).toISOString();
}

export function assertEmailDispositionSchema(db: Database.Database): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(email_items)').all() as Array<{ name: string }>).map((column) => column.name),
  );
  for (const required of ['disposition', 'disposition_at', 'disposition_reason', 'disposition_actor']) {
    if (!columns.has(required))
      throw new Error(
        `feed.db email_items has no ${required} column; start the Host with this release so it applies the feed migration first`,
      );
  }
}

export function previewPendingEmailsBefore(db: Database.Database, cutoff: string): PendingBeforeSummary {
  const accounts = db
    .prepare(
      `
        SELECT account,
               COUNT(*) AS count,
               MIN(received_at) AS oldestReceivedAt,
               MAX(received_at) AS newestReceivedAt,
               MIN(id) AS minId,
               MAX(id) AS maxId
          FROM email_items
         WHERE disposition IS NULL
           AND julianday(received_at) < julianday(@cutoff)
         GROUP BY account
         ORDER BY account
      `,
    )
    .all({ cutoff }) as PendingBeforeAccountSummary[];
  const count = accounts.reduce((sum, account) => sum + account.count, 0);
  return {
    cutoff,
    count,
    minId: accounts.length ? Math.min(...accounts.map((account) => account.minId)) : null,
    maxId: accounts.length ? Math.max(...accounts.map((account) => account.maxId)) : null,
    accounts,
  };
}

export function skipPendingEmailsBefore(db: Database.Database, input: SkipPendingEmailsInput): SkipPendingEmailsResult {
  const reason = input.reason.trim();
  const actor = input.actor.trim();
  if (!reason) throw new Error('A skip reason is required');
  if (!actor) throw new Error('A skip actor is required');
  const run = db.transaction((): SkipPendingEmailsResult => {
    const summary = previewPendingEmailsBefore(db, input.cutoff);
    const { changes } = db
      .prepare(
        `
          UPDATE email_items
             SET disposition = 'skipped',
                 disposition_at = @at,
                 disposition_reason = @reason,
                 disposition_actor = @actor
           WHERE disposition IS NULL
             AND julianday(received_at) < julianday(@cutoff)
        `,
      )
      .run({ at: input.at, reason, actor, cutoff: input.cutoff });
    if (changes !== summary.count)
      throw new Error(`Skip changed ${changes} rows but the preview counted ${summary.count}; rolled back`);
    return { ...summary, skipped: changes, dispositionAt: input.at };
  });
  return run.immediate();
}
