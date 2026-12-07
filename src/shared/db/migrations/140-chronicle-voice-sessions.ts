import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration140CreateChronicleVoiceSessions: Migration = {
  version: 140,
  name: 'chronicle-voice-sessions',
  up: (db: Database.Database) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chronicle_voice_sessions (
        id                     TEXT PRIMARY KEY,
        title                  TEXT,
        status                 TEXT NOT NULL,
        started_at             TEXT NOT NULL,
        ended_at               TEXT,
        duration_sec           INTEGER NOT NULL DEFAULT 0,
        tool_call_count        INTEGER NOT NULL DEFAULT 0,
        transcript_json        TEXT NOT NULL DEFAULT '[]',
        looked_up_cards_json   TEXT NOT NULL DEFAULT '[]',
        draft_date             TEXT,
        draft_title            TEXT,
        draft_text             TEXT,
        committed_document_key TEXT,
        committed_at           TEXT,
        error_message          TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_chronicle_voice_sessions_started
        ON chronicle_voice_sessions(started_at DESC);
    `);
  },
};
