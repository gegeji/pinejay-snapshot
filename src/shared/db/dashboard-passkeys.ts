import { getDb } from './connection.js';

export type WebAuthnChallengePurpose = 'login' | 'register' | 'enroll';

export interface DashboardPasskey {
  credentialId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  signCount: number;
  transports: string[];
  deviceLabel: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface PasskeyRow {
  credential_id: string;
  public_key: Buffer;
  sign_count: number;
  transports: string | null;
  device_label: string;
  created_at: string;
  last_used_at: string | null;
}

function fromRow(row: PasskeyRow): DashboardPasskey {
  return {
    credentialId: row.credential_id,
    publicKey: new Uint8Array(row.public_key),
    signCount: row.sign_count,
    transports: row.transports ? (JSON.parse(row.transports) as string[]) : [],
    deviceLabel: row.device_label,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export function listDashboardPasskeys(): DashboardPasskey[] {
  const rows = getDb().prepare('SELECT * FROM dashboard_passkeys ORDER BY created_at ASC').all() as PasskeyRow[];
  return rows.map(fromRow);
}

export function countDashboardPasskeys(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM dashboard_passkeys').get() as { n: number }).n;
}

export function getDashboardPasskey(credentialId: string): DashboardPasskey | null {
  const row = getDb().prepare('SELECT * FROM dashboard_passkeys WHERE credential_id = ?').get(credentialId) as
    PasskeyRow | undefined;
  return row ? fromRow(row) : null;
}

export function insertDashboardPasskey(passkey: Omit<DashboardPasskey, 'lastUsedAt'>): void {
  getDb()
    .prepare(
      `INSERT INTO dashboard_passkeys (credential_id, public_key, sign_count, transports, device_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      passkey.credentialId,
      Buffer.from(passkey.publicKey),
      passkey.signCount,
      passkey.transports.length ? JSON.stringify(passkey.transports) : null,
      passkey.deviceLabel,
      passkey.createdAt,
    );
}

export function recordDashboardPasskeyUse(credentialId: string, signCount: number, usedAt: string): void {
  getDb()
    .prepare('UPDATE dashboard_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ?')
    .run(signCount, usedAt, credentialId);
}

export function renameDashboardPasskey(credentialId: string, deviceLabel: string): boolean {
  return (
    getDb()
      .prepare('UPDATE dashboard_passkeys SET device_label = ? WHERE credential_id = ?')
      .run(deviceLabel, credentialId).changes > 0
  );
}

export function deleteDashboardPasskey(credentialId: string): boolean {
  return getDb().prepare('DELETE FROM dashboard_passkeys WHERE credential_id = ?').run(credentialId).changes > 0;
}

export function getDashboardPasskeyUserHandle(): string {
  const row = getDb().prepare('SELECT user_handle FROM dashboard_passkey_operator WHERE id = 1').get() as
    { user_handle: string } | undefined;
  if (!row) throw new Error('dashboard_passkey_operator row is missing; run migrations');
  return row.user_handle;
}

export function storeWebAuthnChallenge(
  challenge: string,
  purpose: WebAuthnChallengePurpose,
  expiresAt: number,
  nowSeconds: number,
): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM dashboard_webauthn_challenges WHERE expires_at <= ?').run(nowSeconds);
    db.prepare('INSERT INTO dashboard_webauthn_challenges (challenge, purpose, expires_at) VALUES (?, ?, ?)').run(
      challenge,
      purpose,
      expiresAt,
    );
  })();
}

export function isWebAuthnChallengeUsable(
  challenge: string,
  purpose: WebAuthnChallengePurpose,
  nowSeconds: number,
): boolean {
  return (
    getDb()
      .prepare(
        `SELECT 1 FROM dashboard_webauthn_challenges
         WHERE challenge = ? AND purpose = ? AND expires_at > ? AND consumed_at IS NULL`,
      )
      .get(challenge, purpose, nowSeconds) !== undefined
  );
}

export function consumeWebAuthnChallenge(
  challenge: string,
  purpose: WebAuthnChallengePurpose,
  nowSeconds: number,
): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE dashboard_webauthn_challenges SET consumed_at = ?
         WHERE challenge = ? AND purpose = ? AND expires_at > ? AND consumed_at IS NULL`,
      )
      .run(nowSeconds, challenge, purpose, nowSeconds).changes > 0
  );
}
