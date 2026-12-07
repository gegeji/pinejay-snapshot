import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration089CreateStorageOperationLeases: Migration = {
  version: 89,
  name: 'storage-operation-leases',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS storage_operation_leases (
        resource_key             TEXT NOT NULL,
        holder_id                TEXT NOT NULL,
        mode                     TEXT NOT NULL CHECK (mode IN ('shared', 'exclusive')),
        operation_id             TEXT NOT NULL,
        holder_pid               INTEGER NOT NULL,
        holder_nonce             TEXT NOT NULL,
        holder_process_started_at TEXT NOT NULL,
        host_start_nonce         TEXT,
        expires_at               TEXT NOT NULL,
        renewed_at               TEXT NOT NULL,
        PRIMARY KEY (resource_key, holder_id)
      );

      CREATE INDEX IF NOT EXISTS idx_storage_leases_resource
        ON storage_operation_leases(resource_key);
    `);
  },
};
