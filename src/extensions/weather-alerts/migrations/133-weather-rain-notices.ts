import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration133CreateWeatherRainNotices: Migration = {
  version: 133,
  name: 'weather-rain-notices',
  up(db) {
    db.exec(`
      CREATE TABLE weather_rain_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_group_id TEXT NOT NULL,
        area_name TEXT NOT NULL,
        local_date TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('digest', 'reminder')),
        message_id TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        mm REAL NOT NULL,
        peak_mm REAL NOT NULL,
        max_probability REAL,
        sent_at TEXT NOT NULL,
        last_read_at TEXT,
        last_read_mm REAL,
        UNIQUE (message_id, area_name, kind)
      );
      CREATE INDEX weather_rain_notices_day ON weather_rain_notices (agent_group_id, local_date);
    `);
  },
};
