import type Database from 'better-sqlite3';

import { readGateRecords, type EmailGateRecord } from './gate-store.js';

export type WakeEmailScreen = 'normal' | 'suspicious' | 'unscreened';

export interface WakeEmail {
  readonly id: number;
  readonly accountLabel: string;
  readonly fromName: string | null;
  readonly fromEmail: string;
  readonly subject: string;
  readonly receivedAt: string;
  readonly screen: WakeEmailScreen;
  readonly urgentPushed: boolean;
  readonly sameMatterAs: readonly number[];
}

export interface WakeBatch {
  readonly emails: readonly WakeEmail[];
  readonly lastId: number | null;
  readonly unlisted: number;
  readonly allScreened: boolean;
  readonly newestFetchedAt: string | null;
}

interface Row {
  id: number;
  account: string;
  account_label: string | null;
  from_name: string | null;
  from_email: string;
  subject: string;
  received_at: string;
  fetched_at: string | null;
  urgent_pushed_at: string | null;
}

function screenOf(record: EmailGateRecord | undefined): WakeEmailScreen {
  if (record?.verdict === 'normal') return 'normal';
  if (record?.verdict === 'suspicious') return 'suspicious';
  return 'unscreened';
}

export function readWakeBatch(
  db: Database.Database,
  options: { afterId: number; limit: number; matterSinceIso: string },
): WakeBatch {
  const rows = db
    .prepare(
      `SELECT id, account, account_label, from_name, from_email, subject, received_at, fetched_at, urgent_pushed_at
         FROM email_items
        WHERE id > ? AND (disposition IS NULL OR disposition != 'suppressed')
        ORDER BY id ASC`,
    )
    .all(options.afterId) as Row[];
  const last = db.prepare('SELECT MAX(id) AS id FROM email_items WHERE id > ?').get(options.afterId) as {
    id: number | null;
  };
  const records = readGateRecords(
    db,
    rows.map((row) => row.id),
  );
  const listed = rows.slice(0, options.limit);
  const matters = sameMatters(db, listed, records, options.matterSinceIso);
  let newestFetchedAt: string | null = null;
  for (const row of rows) {
    if (row.fetched_at && (!newestFetchedAt || row.fetched_at > newestFetchedAt)) newestFetchedAt = row.fetched_at;
  }
  return {
    emails: listed.map((row) => ({
      id: row.id,
      accountLabel: row.account_label || row.account,
      fromName: row.from_name,
      fromEmail: row.from_email,
      subject: row.subject,
      receivedAt: row.received_at,
      screen: screenOf(records.get(row.id)),
      urgentPushed: row.urgent_pushed_at !== null,
      sameMatterAs: matters.get(row.id) ?? [],
    })),
    lastId: last.id,
    unlisted: rows.length - listed.length,
    allScreened: rows.every((row) => records.has(row.id)),
    newestFetchedAt,
  };
}

function sameMatters(
  db: Database.Database,
  batch: readonly Row[],
  records: Map<number, EmailGateRecord>,
  sinceIso: string,
): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const keyed = batch.filter((row) => (records.get(row.id)?.deadlines.length ?? 0) > 0);
  if (keyed.length === 0) return out;
  const senders = [...new Set(keyed.map((row) => row.from_email.toLowerCase()))];
  const candidates = db
    .prepare(
      `SELECT e.id, lower(e.from_email) AS sender, g.deadlines_json
         FROM email_items e JOIN email_gate_results g ON g.email_id = e.id
        WHERE lower(e.from_email) IN (${senders.map(() => '?').join(',')})
          AND datetime(e.received_at) >= datetime(?)
          AND g.deadlines_json != '[]'`,
    )
    .all(...senders, sinceIso) as Array<{ id: number; sender: string; deadlines_json: string }>;
  const deadlinesOf = new Map<number, { sender: string; deadlines: Set<string> }>();
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate.deadlines_json);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    deadlinesOf.set(candidate.id, {
      sender: candidate.sender,
      deadlines: new Set(parsed.filter((d): d is string => typeof d === 'string')),
    });
  }
  for (const row of keyed) {
    const mine = records.get(row.id)!.deadlines;
    const sender = row.from_email.toLowerCase();
    const matches: number[] = [];
    for (const [id, other] of deadlinesOf) {
      if (id === row.id || other.sender !== sender) continue;
      if (mine.some((deadline) => other.deadlines.has(deadline))) matches.push(id);
    }
    if (matches.length > 0)
      out.set(
        row.id,
        matches.sort((a, b) => a - b),
      );
  }
  return out;
}
