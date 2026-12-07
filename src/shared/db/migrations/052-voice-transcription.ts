import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration052AddVoiceTranscriptionSettings: Migration = {
  version: 52,
  name: 'voice-transcription',
  up(db: Database.Database): void {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!existing.has('voice_transcription_enabled')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN voice_transcription_enabled INTEGER NOT NULL DEFAULT 1');
    }
    if (!existing.has('voice_echo_transcript')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN voice_echo_transcript INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('voice_max_duration_sec')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN voice_max_duration_sec INTEGER NOT NULL DEFAULT 180');
    }
    if (!existing.has('voice_language')) {
      db.exec('ALTER TABLE agent_groups ADD COLUMN voice_language TEXT');
    }
  },
};
