import { getDb } from './connection.js';

export interface DashboardTotpRow {
  secretEnvelope: string;
  lastUsedStep: number;
  enabledAt: string;
}

export interface DashboardTotpPending {
  setupId: string;
  secretEnvelope: string;
  expiresAt: number;
}

export function getDashboardTotp(): DashboardTotpRow | null {
  const row = getDb()
    .prepare('SELECT secret_envelope, last_used_step, enabled_at FROM dashboard_totp WHERE id = 1')
    .get() as { secret_envelope: string; last_used_step: number; enabled_at: string } | undefined;
  return row
    ? { secretEnvelope: row.secret_envelope, lastUsedStep: row.last_used_step, enabledAt: row.enabled_at }
    : null;
}

export function claimDashboardTotpStep(step: number): boolean {
  return (
    getDb().prepare('UPDATE dashboard_totp SET last_used_step = ? WHERE id = 1 AND last_used_step < ?').run(step, step)
      .changes > 0
  );
}

export function storeDashboardTotpPending(pending: DashboardTotpPending): void {
  getDb()
    .prepare(
      `INSERT INTO dashboard_totp_pending (id, setup_id, secret_envelope, expires_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET setup_id = excluded.setup_id,
         secret_envelope = excluded.secret_envelope, expires_at = excluded.expires_at`,
    )
    .run(pending.setupId, pending.secretEnvelope, pending.expiresAt);
}

export function getDashboardTotpPending(nowSeconds: number): DashboardTotpPending | null {
  const row = getDb()
    .prepare('SELECT setup_id, secret_envelope, expires_at FROM dashboard_totp_pending WHERE id = 1 AND expires_at > ?')
    .get(nowSeconds) as { setup_id: string; secret_envelope: string; expires_at: number } | undefined;
  return row ? { setupId: row.setup_id, secretEnvelope: row.secret_envelope, expiresAt: row.expires_at } : null;
}

export function promoteDashboardTotpPending(input: {
  setupId: string;
  secretEnvelope: string;
  usedStep: number;
  enabledAt: string;
  nowSeconds: number;
  firstCodeDigests: () => { batchId: string; digests: string[] };
}): { promoted: false } | { promoted: true; codesIssued: boolean } {
  const db = getDb();
  return db.transaction(() => {
    const removed = db
      .prepare('DELETE FROM dashboard_totp_pending WHERE id = 1 AND setup_id = ? AND expires_at > ?')
      .run(input.setupId, input.nowSeconds).changes;
    if (removed === 0) return { promoted: false as const };
    db.prepare(
      `INSERT INTO dashboard_totp (id, secret_envelope, last_used_step, enabled_at) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET secret_envelope = excluded.secret_envelope,
         last_used_step = excluded.last_used_step, enabled_at = excluded.enabled_at`,
    ).run(input.secretEnvelope, input.usedStep, input.enabledAt);
    if (countUnusedRecoveryCodesIn(db) > 0) return { promoted: true as const, codesIssued: false };
    const batch = input.firstCodeDigests();
    insertBatch(db, batch.batchId, batch.digests, input.enabledAt);
    return { promoted: true as const, codesIssued: true };
  })();
}

type Db = ReturnType<typeof getDb>;

function countUnusedRecoveryCodesIn(db: Db): number {
  return (
    db.prepare('SELECT COUNT(*) AS n FROM dashboard_recovery_codes WHERE consumed_at IS NULL').get() as { n: number }
  ).n;
}

function insertBatch(db: Db, batchId: string, digests: string[], createdAt: string): void {
  const insert = db.prepare('INSERT INTO dashboard_recovery_codes (digest, batch_id, created_at) VALUES (?, ?, ?)');
  for (const digest of digests) insert.run(digest, batchId, createdAt);
}

export function countUnusedDashboardRecoveryCodes(): number {
  return countUnusedRecoveryCodesIn(getDb());
}

export function replaceDashboardRecoveryCodes(batchId: string, digests: string[], createdAt: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM dashboard_recovery_codes').run();
    insertBatch(db, batchId, digests, createdAt);
  })();
}

export function consumeDashboardRecoveryCode(digest: string, usedAt: string): boolean {
  return (
    getDb()
      .prepare('UPDATE dashboard_recovery_codes SET consumed_at = ? WHERE digest = ? AND consumed_at IS NULL')
      .run(usedAt, digest).changes > 0
  );
}

export interface DashboardAuthFailureState {
  windowStart: number;
  failures: number;
  lockedUntil: number;
}

export function getDashboardAuthFailures(): DashboardAuthFailureState {
  const row = getDb()
    .prepare('SELECT window_start, failures, locked_until FROM dashboard_auth_failures WHERE id = 1')
    .get() as { window_start: number; failures: number; locked_until: number } | undefined;
  return row
    ? { windowStart: row.window_start, failures: row.failures, lockedUntil: row.locked_until }
    : { windowStart: 0, failures: 0, lockedUntil: 0 };
}

export function recordDashboardAuthFailure(
  nowSeconds: number,
  windowSeconds: number,
  limit: number,
  lockSeconds: number,
): DashboardAuthFailureState {
  const db = getDb();
  return db.transaction(() => {
    const current = getDashboardAuthFailures();
    if (current.lockedUntil > nowSeconds) return current;
    const inWindow = nowSeconds - current.windowStart < windowSeconds;
    const failures = inWindow ? current.failures + 1 : 1;
    const windowStart = inWindow ? current.windowStart : nowSeconds;
    const next =
      failures >= limit
        ? { windowStart: nowSeconds, failures: 0, lockedUntil: nowSeconds + lockSeconds }
        : { windowStart, failures, lockedUntil: current.lockedUntil };
    db.prepare(
      `INSERT INTO dashboard_auth_failures (id, window_start, failures, locked_until) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET window_start = excluded.window_start,
         failures = excluded.failures, locked_until = excluded.locked_until`,
    ).run(next.windowStart, next.failures, next.lockedUntil);
    return next;
  })();
}

export function clearDashboardAuthFailures(): void {
  getDb().prepare('UPDATE dashboard_auth_failures SET failures = 0 WHERE id = 1').run();
}
