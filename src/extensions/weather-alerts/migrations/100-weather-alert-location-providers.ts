import type Database from 'better-sqlite3';

import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration100AddWeatherAreaLocationProviders: Migration = {
  version: 100,
  name: 'weather-alert-location-providers',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE weather_alert_areas RENAME COLUMN station_code TO source_location_id;
      ALTER TABLE weather_alert_areas ADD COLUMN provider TEXT NOT NULL DEFAULT 'china-weather';
      ALTER TABLE weather_alert_areas ADD COLUMN latitude REAL;
      ALTER TABLE weather_alert_areas ADD COLUMN longitude REAL;
      ALTER TABLE weather_alert_areas ADD COLUMN time_zone TEXT;
    `);
  },
};
