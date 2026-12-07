import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

export const migration055RecreateVoiceEchoColumnDefaultOn: Migration = {
  version: 55,
  name: 'voice-echo-default-on',
  up(db: Database.Database): void {
    const col = (
      db.prepare('PRAGMA table_info(agent_groups)').all() as Array<{ name: string; dflt_value: unknown }>
    ).find((c) => c.name === 'voice_echo_transcript');
    if (!col || String(col.dflt_value) !== '0') return;

    db.exec('ALTER TABLE agent_groups DROP COLUMN voice_echo_transcript');
    db.exec('ALTER TABLE agent_groups ADD COLUMN voice_echo_transcript INTEGER NOT NULL DEFAULT 1');
  },
};
