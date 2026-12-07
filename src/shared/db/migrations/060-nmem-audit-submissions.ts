import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration060CreateNmemAuditSubmissions: Migration = {
  version: 60,
  name: 'nmem-audit-submissions',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nmem_audit_submissions (
        id                               TEXT PRIMARY KEY,
        message_out_id                   TEXT NOT NULL UNIQUE,
        source_session_id                TEXT NOT NULL,
        source_agent_group_id            TEXT NOT NULL,
        source_task_id                   TEXT,
        source_series_id                 TEXT,
        source_incarnation_id            TEXT,
        turn_id                          TEXT,
        turn_classification              TEXT NOT NULL,
        task_ids_json                    TEXT NOT NULL,
        contributor_ids_json             TEXT NOT NULL,
        turn_context_json                TEXT NOT NULL,
        status                           TEXT NOT NULL CHECK (
          status IN ('processing', 'accepted', 'rejected', 'platform_failed')
        ),
        stage                            TEXT NOT NULL,
        error_code                       TEXT,
        validation_errors_json           TEXT NOT NULL,
        container_validation_errors_json TEXT NOT NULL,
        report_json                      TEXT NOT NULL,
        report_hash                      TEXT NOT NULL,
        accepted_report_id               TEXT,
        model                            TEXT,
        submitted_at                     TEXT,
        received_at                      TEXT NOT NULL,
        processed_at                     TEXT,
        created_at                       TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_nmem_audit_submissions_task
        ON nmem_audit_submissions(source_task_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_nmem_audit_submissions_session
        ON nmem_audit_submissions(source_session_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_nmem_audit_submissions_status
        ON nmem_audit_submissions(status, received_at DESC);
    `);
  },
};
