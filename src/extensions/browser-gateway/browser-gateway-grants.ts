import { randomUUID } from 'node:crypto';

import { getDb } from '../../shared/db/connection.js';
import type { BrowserGatewayForegroundGrant } from '../../shared/types.js';

export interface CreateGrantInput {
  agent_group_id: string;
  session_id: string | null;
  site: string;
  command: string;
  args_json: string;
  ttl_ms: number;
}

export function createGrant(input: CreateGrantInput): BrowserGatewayForegroundGrant {
  const token = `bggrnt-${randomUUID()}`;
  const now = Date.now();
  const expires = now + Math.max(input.ttl_ms, -now);
  getDb()
    .prepare(
      `INSERT INTO browser_gateway_foreground_grants
         (token, agent_group_id, session_id, site, command, args_json, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(token, input.agent_group_id, input.session_id, input.site, input.command, input.args_json, now, expires);
  return {
    token,
    agent_group_id: input.agent_group_id,
    session_id: input.session_id,
    site: input.site,
    command: input.command,
    args_json: input.args_json,
    status: 'pending',
    created_at: now,
    expires_at: expires,
    resolved_at: null,
  };
}

export function getGrant(token: string): BrowserGatewayForegroundGrant | null {
  const row = getDb()
    .prepare(
      `SELECT token, agent_group_id, session_id, site, command, args_json, status, created_at, expires_at, resolved_at
         FROM browser_gateway_foreground_grants
        WHERE token = ?`,
    )
    .get(token) as BrowserGatewayForegroundGrant | undefined;
  return row ?? null;
}

export function markGrantApproved(token: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE browser_gateway_foreground_grants
          SET status = 'approved', resolved_at = ?
        WHERE token = ? AND status = 'pending'`,
    )
    .run(Date.now(), token);
  return result.changes > 0;
}

export function markGrantRejected(token: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE browser_gateway_foreground_grants
          SET status = 'rejected', resolved_at = ?
        WHERE token = ? AND status = 'pending'`,
    )
    .run(Date.now(), token);
  return result.changes > 0;
}

export function consumeGrant(token: string): boolean {
  const now = Date.now();
  const result = getDb()
    .prepare(
      `UPDATE browser_gateway_foreground_grants
          SET status = 'consumed', resolved_at = ?
        WHERE token = ? AND status = 'approved' AND expires_at > ?`,
    )
    .run(now, token, now);
  return result.changes > 0;
}

export function expireOldGrants(): number {
  const now = Date.now();
  const result = getDb()
    .prepare(
      `UPDATE browser_gateway_foreground_grants
          SET status = 'expired', resolved_at = ?
        WHERE status = 'pending' AND expires_at <= ?`,
    )
    .run(now, now);
  return result.changes;
}
