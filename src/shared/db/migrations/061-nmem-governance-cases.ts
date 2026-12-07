import type { Migration } from './index.js';

export const migration061CreateNmemGovernanceCases: Migration = {
  version: 61,
  name: 'nmem-governance-cases',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS nmem_governance_cases (
        case_id TEXT PRIMARY KEY,
        source_task_id TEXT,
        source_session_id TEXT NOT NULL,
        source_agent_group_id TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('private', 'shareable')),
        case_json TEXT NOT NULL,
        widget_id TEXT,
        telegraph_url TEXT,
        delivery_status TEXT NOT NULL CHECK (
          delivery_status IN ('processing', 'dossier_delivered', 'approval_requested', 'failed')
        ),
        delivery_error TEXT,
        approval_id TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_nmem_governance_cases_task
        ON nmem_governance_cases(source_task_id)
        WHERE source_task_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_nmem_governance_cases_updated
        ON nmem_governance_cases(updated_at DESC);
    `);
  },
};
