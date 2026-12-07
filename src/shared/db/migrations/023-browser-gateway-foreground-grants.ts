import type { Migration } from './index.js';

export const migration023CreateBrowserForegroundGrants: Migration = {
  version: 23,
  name: 'browser-gateway-foreground-grants',
  up(db) {
    db.exec(`
      CREATE TABLE browser_gateway_foreground_grants (
        token           TEXT PRIMARY KEY,
        agent_group_id  TEXT NOT NULL,
        session_id      TEXT,
        site            TEXT NOT NULL,
        command         TEXT NOT NULL,
        args_json       TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','approved','rejected','expired','consumed')),
        created_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL,
        resolved_at     INTEGER
      );

      CREATE INDEX idx_bgfg_status_expires
        ON browser_gateway_foreground_grants(status, expires_at);

      CREATE INDEX idx_bgfg_agent_group
        ON browser_gateway_foreground_grants(agent_group_id);
    `);
  },
};
