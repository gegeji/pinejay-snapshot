import type Database from 'better-sqlite3';

import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration101AddWeatherAreaProviderConfig: Migration = {
  version: 101,
  name: 'weather-alert-provider-config',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE weather_alert_areas
        ADD COLUMN provider_config_json TEXT NOT NULL DEFAULT '{}';
    `);
  },
};
