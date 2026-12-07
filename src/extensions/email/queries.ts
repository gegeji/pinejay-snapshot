import type Database from 'better-sqlite3';

export type EmailImportance = 'high' | 'normal' | 'low';

export interface EmailItemInput {
  account: string;
  account_label: string;
  message_id: string;
  from_email: string;
  from_name?: string | null;
  subject: string;
  body: string;
  received_at: string;
  fetched_at: string;
  importance?: EmailImportance | null;
  starred?: boolean;
  provider_id?: string;
}

export interface EmailItem extends Omit<EmailItemInput, 'provider_id'> {
  id: number;
  from_name: string | null;
  importance: EmailImportance | null;
  starred: boolean;
  summarized_at: string | null;
  urgent_pushed_at: string | null;
  disposition: EmailDisposition | null;
  disposition_at: string | null;
  disposition_reason: string | null;
  disposition_actor: string | null;
  digest_pending_rounds?: number;
}

export type EmailDisposition = 'summarized' | 'suppressed' | 'skipped';

export const EMAIL_DIGEST_ACTOR = 'host:email-digest';
export const EMAIL_FETCH_ACTOR = 'host:email-fetch';

export function emailMessageKey(messageId: string): string | null {
  const key = messageId.replace(/^[<> ]+|[<> ]+$/g, '').toLowerCase();
  return key.includes('@') ? key : null;
}
const EMAIL_MESSAGE_KEY_SQL = "lower(trim(message_id, '<> '))";

type EmailItemRow = Omit<EmailItem, 'starred'> & {
  starred: number;
};

export function insertEmailItems(db: Database.Database, items: EmailItemInput[]): number {
  const insert = db.prepare(
    `
      INSERT OR IGNORE INTO email_items (
        account,
        account_label,
        message_id,
        from_email,
        from_name,
        subject,
        body,
        received_at,
        fetched_at,
        importance,
        starred
      )
      VALUES (
        @account,
        @account_label,
        @message_id,
        @from_email,
        @from_name,
        @subject,
        @body,
        @received_at,
        @fetched_at,
        @importance,
        @starred
      )
    `,
  );

  const findStored = db.prepare('SELECT id FROM email_items WHERE account = ? AND message_id = ?');
  const recordProviderId = db.prepare(
    'INSERT OR IGNORE INTO email_provider_ids (account, provider_id, email_id) VALUES (?, ?, ?)',
  );

  const findKept = db.prepare(
    `SELECT id, disposition FROM email_items
      WHERE ${EMAIL_MESSAGE_KEY_SQL} = ? AND account != ? AND id < ?
      ORDER BY id LIMIT 1`,
  );
  const suppressCopy = db.prepare(
    `UPDATE email_items
        SET disposition = 'suppressed', disposition_at = ?, disposition_reason = ?, disposition_actor = ?
      WHERE id = ?`,
  );
  const mergeIntoKept = db.prepare(
    `UPDATE email_items
        SET starred = MAX(starred, ?),
            importance = CASE WHEN ? = 'high' THEN 'high' ELSE importance END
      WHERE id = ?`,
  );

  const run = db.transaction((batch: EmailItemInput[]) => {
    let inserted = 0;
    for (const item of batch) {
      const result = insert.run(toEmailParams(item));
      inserted += result.changes;
      if (item.provider_id) {
        const stored = result.changes
          ? Number(result.lastInsertRowid)
          : (findStored.get(item.account, item.message_id) as { id: number } | undefined)?.id;
        if (stored !== undefined) recordProviderId.run(item.account, item.provider_id, stored);
      }
      const key = emailMessageKey(item.message_id);
      if (!result.changes || !key) continue;
      const id = Number(result.lastInsertRowid);
      const kept = findKept.get(key, item.account, id) as { id: number; disposition: string | null } | undefined;
      if (!kept) continue;
      suppressCopy.run(item.fetched_at, `duplicate_message_id: kept email ${kept.id}`, EMAIL_FETCH_ACTOR, id);
      if (kept.disposition === null) mergeIntoKept.run(item.starred ? 1 : 0, item.importance ?? null, kept.id);
    }
    return inserted;
  });

  return run(items) as number;
}

export function selectStoredProviderIds(db: Database.Database, account: string, providerIds: string[]): Set<string> {
  const stored = new Set<string>();
  const find = db.prepare('SELECT 1 FROM email_provider_ids WHERE account = ? AND provider_id = ?');
  for (const id of providerIds) {
    if (find.get(account, id)) stored.add(id);
  }
  return stored;
}

export interface SelectPendingOptions {
  limit: number;
  maxTotalBodyBytes?: number;
}

export function selectPendingEmails(db: Database.Database, opts: SelectPendingOptions): EmailItem[] {
  const rows = db
    .prepare(
      `
        SELECT *
        FROM email_items
        WHERE disposition IS NULL
        ORDER BY datetime(received_at) ASC, id ASC
        LIMIT @limit
      `,
    )
    .all({ limit: opts.limit }) as EmailItemRow[];

  const normalized = rows.map((row) => normalizeEmailItem(row));
  if (opts.maxTotalBodyBytes === undefined) return normalized;
  return capBatchByTotalBodyBytes(normalized, opts.maxTotalBodyBytes);
}

export interface UrgentCandidateRow {
  id: number;
  from_email: string;
  subject: string;
  importance: EmailImportance | null;
  starred: boolean;
}

export function selectUrgentCandidateEmails(db: Database.Database, opts: { limit: number }): UrgentCandidateRow[] {
  const rows = db
    .prepare(
      `
        SELECT id, from_email, subject, importance, starred
        FROM email_items
        WHERE urgent_pushed_at IS NULL AND disposition IS NULL
        ORDER BY datetime(received_at) DESC, id DESC
        LIMIT @limit
      `,
    )
    .all({ limit: opts.limit }) as Array<{
    id: number;
    from_email: string;
    subject: string;
    importance: EmailImportance | null;
    starred: number;
  }>;
  return rows.map((row) => ({ ...row, starred: row.starred === 1 }));
}

function capBatchByTotalBodyBytes(rows: EmailItem[], maxTotalBodyBytes: number): EmailItem[] {
  const selected: EmailItem[] = [];
  let total = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(row.body, 'utf8');
    if (selected.length > 0 && total + size > maxTotalBodyBytes) break;
    selected.push(row);
    total += size;
  }
  return selected;
}

export interface PendingEmailStats {
  count: number;
  oldestReceivedAt: string | null;
}

export function selectPendingEmailStats(db: Database.Database): PendingEmailStats {
  const row = db
    .prepare(
      `
        -- received_at is uniform ISO-8601 with a Z suffix, so lexicographic MIN
        -- equals chronological min; avoid datetime() which strips the Z and
        -- makes the value TZ-ambiguous when the host parses it for age.
        SELECT COUNT(*) AS count, MIN(received_at) AS oldest
        FROM email_items
        WHERE disposition IS NULL
      `,
    )
    .get() as { count: number; oldest: string | null };
  return { count: row.count, oldestReceivedAt: row.oldest };
}

export function selectMaxEmailId(db: Database.Database): number {
  const row = db.prepare('SELECT MAX(id) AS id FROM email_items').get() as { id: number | null };
  return row.id ?? 0;
}

export function selectEmailsByIds(db: Database.Database, ids: number[]): EmailItem[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `
        SELECT *
        FROM email_items
        WHERE id IN (${placeholders})
        ORDER BY datetime(received_at) ASC, id ASC
      `,
    )
    .all(...ids) as EmailItemRow[];

  return rows.map((row) => normalizeEmailItem(row));
}

export function selectedEmailsArePending(db: Database.Database, ids: number[]): boolean {
  if (ids.length === 0) return true;
  const uniqueIds = Array.from(new Set(ids));
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const row = db
    .prepare(
      `
        SELECT COUNT(*) AS count
        FROM email_items
        WHERE id IN (${placeholders})
          AND disposition IS NULL
      `,
    )
    .get(...uniqueIds) as { count: number };
  return row.count === uniqueIds.length;
}

export function markEmailsSummarized(
  db: Database.Database,
  ids: number[],
  summarizedAt: string,
  reason: string | null = null,
): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE email_items
        SET summarized_at = ?,
            disposition = 'summarized',
            disposition_at = ?,
            disposition_reason = ?,
            disposition_actor = ?
      WHERE id IN (${placeholders})`,
  ).run(summarizedAt, summarizedAt, reason, EMAIL_DIGEST_ACTOR, ...ids);
}

export interface EmailSuppressionRecord {
  id: number;
  reason: string;
  detail: string;
}

export function markEmailsSuppressed(db: Database.Database, items: EmailSuppressionRecord[], at: string): void {
  if (items.length === 0) return;
  const update = db.prepare(
    `UPDATE email_items
        SET disposition = 'suppressed',
            disposition_at = ?,
            disposition_reason = ?,
            disposition_actor = ?
      WHERE id = ? AND disposition IS NULL`,
  );
  db.transaction(() => {
    for (const item of items) update.run(at, `${item.reason}: ${item.detail}`, EMAIL_DIGEST_ACTOR, item.id);
  })();
}

export function markUrgentEmailsPushed(db: Database.Database, ids: number[], pushedAt: string): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(`UPDATE email_items SET urgent_pushed_at = ? WHERE id IN (${placeholders})`).run(pushedAt, ...ids);
}

function toEmailParams(item: EmailItemInput) {
  return {
    account: item.account,
    account_label: item.account_label,
    message_id: item.message_id,
    from_email: item.from_email,
    from_name: item.from_name ?? null,
    subject: item.subject,
    body: item.body,
    received_at: item.received_at,
    fetched_at: item.fetched_at,
    importance: item.importance ?? null,
    starred: item.starred === true ? 1 : 0,
  };
}

function normalizeEmailItem(row: EmailItemRow): EmailItem {
  return {
    ...row,
    starred: row.starred === 1,
  };
}
