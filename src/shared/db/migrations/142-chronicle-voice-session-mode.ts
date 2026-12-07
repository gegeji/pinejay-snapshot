import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration142RecordChronicleVoiceSessionMode: Migration = {
  version: 142,
  name: 'chronicle-voice-session-mode',
  up(db: Database.Database) {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(chronicle_voice_sessions)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!columns.has('mode')) db.exec('ALTER TABLE chronicle_voice_sessions ADD COLUMN mode TEXT');
    if (!columns.has('model')) db.exec('ALTER TABLE chronicle_voice_sessions ADD COLUMN model TEXT');
  },
};
