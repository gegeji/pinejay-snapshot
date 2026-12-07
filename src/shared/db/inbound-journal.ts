import type { InboundEvent } from '../channels/adapter.js';
import { getDb } from './connection.js';
import { recordInboundTextCopy } from './inbound-text-copies.js';

export type JournalStatus = 'received' | 'replaying' | 'committed' | 'dead';

export function idemKey(event: InboundEvent): string {
  return `${event.channelType}:${event.platformId}:${event.threadId ?? ''}:${event.message.id}`;
}

export interface RecordResult {
  fresh: boolean;
  status: JournalStatus;
}

export type RoutingStatus = 'received' | 'replaying';

export function recordObserved(event: InboundEvent): RecordResult {
  const db = getDb();
  const key = idemKey(event);
  const receivedAt = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO inbound_journal
         (idem_key, channel_type, platform_id, thread_id, platform_message_id, payload, status, received_at)
       VALUES (@idem_key, @channel_type, @platform_id, @thread_id, @platform_message_id, @payload, 'received', @received_at)`,
    )
    .run({
      idem_key: key,
      channel_type: event.channelType,
      platform_id: event.platformId,
      thread_id: event.threadId,
      platform_message_id: event.message.id,
      payload: JSON.stringify(event),
      received_at: receivedAt,
    });
  if (info.changes > 0) recordInboundTextCopy(key, event, receivedAt);
  const row = db.prepare('SELECT status FROM inbound_journal WHERE idem_key = ?').get(key) as
    { status: JournalStatus } | undefined;
  return { fresh: info.changes > 0, status: row?.status ?? 'received' };
}

export function countNonTerminalRows(): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM inbound_journal WHERE status IN ('received', 'replaying')`)
    .get() as { n: number };
  return row.n;
}

export function recordCommittedObservation(event: InboundEvent): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO inbound_journal
         (idem_key, channel_type, platform_id, thread_id, platform_message_id, payload, status, received_at, committed_at)
       VALUES (@idem_key, @channel_type, @platform_id, @thread_id, @platform_message_id, @payload, 'committed', @now, @now)
       ON CONFLICT(idem_key) DO UPDATE SET
         payload = excluded.payload,
         status = 'committed',
         owner = NULL,
         committed_at = excluded.committed_at,
         last_error = NULL
       WHERE inbound_journal.status = 'received'`,
    )
    .run({
      idem_key: idemKey(event),
      channel_type: event.channelType,
      platform_id: event.platformId,
      thread_id: event.threadId,
      platform_message_id: event.message.id,
      payload: JSON.stringify(event),
      now,
    });
}

export function claimForLiveRouting(key: string, owner: string): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE inbound_journal
            SET owner = ?
          WHERE idem_key = ? AND status = 'received' AND owner IS NULL`,
      )
      .run(owner, key).changes === 1
  );
}

export function releaseLiveRoutingClaim(key: string, owner: string): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE inbound_journal
            SET owner = NULL
          WHERE idem_key = ? AND status = 'received' AND owner = ?`,
      )
      .run(key, owner).changes === 1
  );
}

export function updateUnclaimedObservedPayload(event: InboundEvent): boolean {
  const updated =
    getDb()
      .prepare(
        `UPDATE inbound_journal
            SET payload = ?
          WHERE idem_key = ? AND status = 'received' AND owner IS NULL`,
      )
      .run(JSON.stringify(event), idemKey(event)).changes === 1;
  if (updated) recordInboundTextCopy(idemKey(event), event, new Date().toISOString(), { replace: true });
  return updated;
}

export function updateObservedPayload(event: InboundEvent, owner: string): boolean {
  const updated =
    getDb()
      .prepare(
        `UPDATE inbound_journal
            SET payload = ?
          WHERE idem_key = ? AND status = 'received' AND owner = ?`,
      )
      .run(JSON.stringify(event), idemKey(event), owner).changes === 1;
  if (updated) recordInboundTextCopy(idemKey(event), event, new Date().toISOString(), { replace: true });
  return updated;
}

export function markCommitted(key: string, owner: string, from: RoutingStatus): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE inbound_journal
            SET status = 'committed', committed_at = ?, last_error = NULL
          WHERE idem_key = ? AND status = ? AND owner = ?`,
      )
      .run(new Date().toISOString(), key, from, owner).changes === 1
  );
}

export function recordRouteFailure(
  key: string,
  owner: string,
  from: RoutingStatus,
  err: unknown,
  attemptCap: number,
): { status: 'received' | 'dead'; attempts: number } | null {
  const row = getDb()
    .prepare(
      `UPDATE inbound_journal
          SET status = CASE WHEN attempts + 1 >= @cap THEN 'dead' ELSE 'received' END,
              owner = CASE WHEN attempts + 1 >= @cap THEN owner ELSE NULL END,
              attempts = attempts + 1,
              last_error = @error
        WHERE idem_key = @key AND status = @from AND owner = @owner
        RETURNING status, attempts`,
    )
    .get({ cap: attemptCap, error: errText(err), key, from, owner }) as
    { status: 'received' | 'dead'; attempts: number } | undefined;
  return row ?? null;
}

export function markDead(key: string, owner: string, from: RoutingStatus, err: unknown): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE inbound_journal
            SET status = 'dead', last_error = ?
          WHERE idem_key = ? AND status = ? AND owner = ?`,
      )
      .run(errText(err), key, from, owner).changes === 1
  );
}

export interface ClaimedRow {
  idem_key: string;
  payload: string;
  attempts: number;
}

export function reclaimOrphanedClaims(): number {
  return getDb()
    .prepare(`UPDATE inbound_journal SET status = 'received', owner = NULL WHERE status = 'replaying'`)
    .run().changes;
}

export function claimForReplay(owner: string, notAfterIso?: string): ClaimedRow[] {
  const db = getDb();
  return db.transaction(() => {
    if (notAfterIso) {
      db.prepare(
        `UPDATE inbound_journal SET status = 'replaying', owner = ? WHERE status = 'received' AND received_at < ?`,
      ).run(owner, notAfterIso);
    } else {
      db.prepare(`UPDATE inbound_journal SET status = 'replaying', owner = ? WHERE status = 'received'`).run(owner);
    }
    return db
      .prepare(
        `SELECT idem_key, payload, attempts FROM inbound_journal WHERE status = 'replaying' AND owner = ? ORDER BY received_at`,
      )
      .all(owner) as ClaimedRow[];
  })();
}

export function countByStatus(status: JournalStatus): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM inbound_journal WHERE status = ?').get(status) as { c: number }).c;
}

export function pruneInboundJournal(beforeIso: string): number {
  return getDb()
    .prepare(
      `DELETE FROM inbound_journal
        WHERE status IN ('committed','dead')
          AND COALESCE(committed_at, received_at) < ?`,
    )
    .run(beforeIso).changes;
}

function errText(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
