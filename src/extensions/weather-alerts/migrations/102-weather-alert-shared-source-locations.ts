import type Database from 'better-sqlite3';

import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration102AllowWeatherAreasToShareSourceLocation: Migration = {
  version: 102,
  name: 'weather-alert-shared-source-locations',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE weather_alert_area_state_backup AS
        SELECT * FROM weather_alert_area_state;

      DROP TABLE weather_alert_area_state;

      CREATE TABLE weather_alert_areas_next (
        agent_group_id      TEXT NOT NULL REFERENCES weather_alert_monitors(agent_group_id) ON DELETE CASCADE,
        area_name           TEXT NOT NULL,
        source_location_id  TEXT NOT NULL,
        created_at          TEXT NOT NULL,
        provider            TEXT NOT NULL DEFAULT 'china-weather',
        latitude            REAL,
        longitude           REAL,
        time_zone           TEXT,
        provider_config_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (agent_group_id, area_name)
      );

      INSERT INTO weather_alert_areas_next
        (agent_group_id, area_name, source_location_id, created_at, provider,
         latitude, longitude, time_zone, provider_config_json)
      SELECT agent_group_id, area_name, source_location_id, created_at, provider,
             latitude, longitude, time_zone, provider_config_json
        FROM weather_alert_areas;

      DROP TABLE weather_alert_areas;
      ALTER TABLE weather_alert_areas_next RENAME TO weather_alert_areas;

      CREATE TABLE weather_alert_area_state (
        agent_group_id  TEXT NOT NULL,
        area_name       TEXT NOT NULL,
        alerts_json     TEXT NOT NULL,
        fingerprint     TEXT NOT NULL,
        observed_at     TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, area_name),
        FOREIGN KEY (agent_group_id, area_name)
          REFERENCES weather_alert_areas(agent_group_id, area_name) ON DELETE CASCADE
      );

      INSERT INTO weather_alert_area_state
        (agent_group_id, area_name, alerts_json, fingerprint, observed_at)
      SELECT agent_group_id, area_name, alerts_json, fingerprint, observed_at
        FROM weather_alert_area_state_backup;

      DROP TABLE weather_alert_area_state_backup;
    `);
  },
};
