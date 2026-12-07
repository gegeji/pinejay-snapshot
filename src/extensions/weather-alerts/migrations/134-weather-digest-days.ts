import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration134CreateWeatherDigestDays: Migration = {
  version: 134,
  name: 'weather-digest-days',
  up(db) {
    db.exec(`
      CREATE TABLE weather_digest_days (
        agent_group_id TEXT NOT NULL,
        area_name TEXT NOT NULL,
        local_date TEXT NOT NULL,
        high_c REAL,
        low_c REAL,
        lines_json TEXT NOT NULL,
        written_by TEXT NOT NULL CHECK (written_by IN ('editor', 'thresholds')),
        message_id TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, area_name, local_date)
      );
    `);
  },
};
