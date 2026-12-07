import type Database from 'better-sqlite3';

const PROTOCOL_FAMILIES = ['anthropic', 'openai'] as const;
export type ProtocolFamily = (typeof PROTOCOL_FAMILIES)[number];

export function isSupportedProtocolFamily(family: string): family is ProtocolFamily {
  return (PROTOCOL_FAMILIES as readonly string[]).includes(family);
}

export type UpstreamAuth = 'protocol-default' | 'bearer';

export interface ApiOutlet {
  id: string;
  upstream: string;
  authEnvVar: string;
  protocolFamily: ProtocolFamily;
  upstreamAuth?: UpstreamAuth;
  rpmLimit: number | null;
  fallbackOutletId: string | null;
  poolCredentialEnvVars?: string[];
}

export function outletCredentialPool(outlet: ApiOutlet): string[] {
  const seen = new Set<string>();
  const pool: string[] = [];
  for (const envVar of [outlet.authEnvVar, ...(outlet.poolCredentialEnvVars ?? [])]) {
    if (seen.has(envVar)) continue;
    seen.add(envVar);
    pool.push(envVar);
  }
  return pool;
}

export interface OutletRegistry {
  outlets: Map<string, ApiOutlet>;
}

interface OutletRow {
  id: string;
  upstream: string;
  auth_env_var: string;
  protocol_family: string;
  upstream_auth: string;
  rpm_limit: number | null;
  fallback_outlet_id: string | null;
}

interface CredentialRow {
  outlet_id: string;
  env_var: string;
}

export function loadOutletRegistry(db: Database.Database): OutletRegistry {
  const outletRows = db
    .prepare(
      `SELECT id, upstream, auth_env_var, protocol_family, upstream_auth, rpm_limit, fallback_outlet_id
       FROM api_outlets`,
    )
    .all() as OutletRow[];

  const outlets = new Map<string, ApiOutlet>();
  for (const row of outletRows) {
    outlets.set(row.id, {
      id: row.id,
      upstream: row.upstream,
      authEnvVar: row.auth_env_var,
      protocolFamily: row.protocol_family as ProtocolFamily,
      upstreamAuth: row.upstream_auth as UpstreamAuth,
      rpmLimit: row.rpm_limit,
      fallbackOutletId: row.fallback_outlet_id,
    });
  }

  const credentialRows = db
    .prepare(
      `SELECT outlet_id, env_var
       FROM api_outlet_credentials
       ORDER BY created_at ASC, id ASC`,
    )
    .all() as CredentialRow[];
  for (const row of credentialRows) {
    const outlet = outlets.get(row.outlet_id);
    if (!outlet) continue;
    (outlet.poolCredentialEnvVars ??= []).push(row.env_var);
  }

  return { outlets };
}
