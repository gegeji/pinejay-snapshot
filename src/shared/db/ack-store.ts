import type Database from 'better-sqlite3';

export interface AckStore {
  shouldEmit(dedupeKey: string, now: Date): boolean;
  markEmitted(dedupeKey: string, now: Date, windowMs: number): void;
  pruneExpired(now: Date): number;
  loadAll(): Record<string, string>;
}

export function makeAckStore(db: Database.Database): AckStore {
  const selectStmt = db.prepare<[string]>('SELECT expires_at FROM runtime_event_acks WHERE dedupe_key = ?');
  const selectAllStmt = db.prepare('SELECT dedupe_key, expires_at FROM runtime_event_acks');
  const upsertStmt = db.prepare<[string, string, string]>(`
    INSERT INTO runtime_event_acks (dedupe_key, emitted_at, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      emitted_at = excluded.emitted_at,
      expires_at = excluded.expires_at
  `);
  const pruneStmt = db.prepare<[string]>('DELETE FROM runtime_event_acks WHERE expires_at < ?');

  return {
    shouldEmit(dedupeKey, now) {
      const row = selectStmt.get(dedupeKey) as { expires_at: string } | undefined;
      if (!row) return true;
      return new Date(row.expires_at).getTime() < now.getTime();
    },
    markEmitted(dedupeKey, now, windowMs) {
      const emitted = now.toISOString();
      const expires = new Date(now.getTime() + windowMs).toISOString();
      upsertStmt.run(dedupeKey, emitted, expires);
    },
    pruneExpired(now) {
      const res = pruneStmt.run(now.toISOString());
      return res.changes;
    },
    loadAll() {
      const rows = selectAllStmt.all() as Array<{ dedupe_key: string; expires_at: string }>;
      const out: Record<string, string> = {};
      for (const row of rows) out[row.dedupe_key] = row.expires_at;
      return out;
    },
  };
}
