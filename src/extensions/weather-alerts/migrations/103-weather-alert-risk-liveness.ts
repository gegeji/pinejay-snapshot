import type Database from 'better-sqlite3';

import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration103AddDailyHealthCheckAndRetuneWeatherPolling: Migration = {
  version: 103,
  name: 'weather-alert-risk-liveness',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE weather_alert_monitors
        ADD COLUMN health_hour_local INTEGER NOT NULL DEFAULT 20
        CHECK (health_hour_local BETWEEN 0 AND 23);
      ALTER TABLE weather_alert_monitors
        ADD COLUMN last_health_date TEXT;

      UPDATE weather_alert_monitors
         SET poll_interval_minutes = CASE WHEN poll_interval_minutes = 5 THEN 15 ELSE poll_interval_minutes END,
             outage_after_minutes = CASE WHEN outage_after_minutes = 180 THEN 20 ELSE outage_after_minutes END;
    `);
  },
};
