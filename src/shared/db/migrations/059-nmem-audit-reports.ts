import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration059CreateNmemAuditReports: Migration = {
  version: 59,
  name: 'nmem-audit-reports',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nmem_audit_reports (
        id                    TEXT PRIMARY KEY,
        schema_version        INTEGER NOT NULL,
        source_task_id        TEXT NOT NULL UNIQUE,
        source_series_id      TEXT,
        source_session_id     TEXT NOT NULL,
        run_at                TEXT NOT NULL,
        completed_at          TEXT NOT NULL,
        outcome               TEXT NOT NULL CHECK (outcome IN ('clean', 'findings', 'insufficient_evidence')),
        severity              TEXT NOT NULL CHECK (severity IN ('none', 'low', 'medium', 'high', 'critical')),
        title                 TEXT NOT NULL,
        scope                 TEXT NOT NULL,
        trigger_reason        TEXT NOT NULL,
        trace_json            TEXT NOT NULL,
        material_json         TEXT NOT NULL,
        findings_json         TEXT NOT NULL,
        counterevidence_json  TEXT NOT NULL,
        rationale             TEXT NOT NULL,
        report_json           TEXT NOT NULL,
        report_hash           TEXT NOT NULL,
        model                 TEXT,
        transcript_ref        TEXT,
        created_at            TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_nmem_audit_reports_completed
        ON nmem_audit_reports(completed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_nmem_audit_reports_outcome
        ON nmem_audit_reports(outcome, completed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_nmem_audit_reports_session
        ON nmem_audit_reports(source_session_id, completed_at DESC);
    `);
  },
};
