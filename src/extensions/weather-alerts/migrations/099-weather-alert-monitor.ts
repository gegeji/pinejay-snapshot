import type Database from 'better-sqlite3';

import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration099CreateWeatherAlertMonitors: Migration = {
  version: 99,
  name: 'host-weather-alert-monitor',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE weather_alert_monitors (
        agent_group_id          TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
        session_id              TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        channel_type            TEXT NOT NULL,
        platform_id             TEXT NOT NULL,
        thread_id               TEXT,
        notify_user_id          TEXT,
        enabled                 INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        poll_interval_minutes   INTEGER NOT NULL DEFAULT 5 CHECK (poll_interval_minutes >= 1),
        daily_hour_local        INTEGER NOT NULL DEFAULT 8 CHECK (daily_hour_local BETWEEN 0 AND 23),
        outage_after_minutes    INTEGER NOT NULL DEFAULT 180 CHECK (outage_after_minutes >= 1),
        last_success_at         TEXT,
        failure_started_at      TEXT,
        outage_notified_at      TEXT,
        last_daily_date         TEXT,
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
      );

      CREATE TABLE weather_alert_areas (
        agent_group_id  TEXT NOT NULL REFERENCES weather_alert_monitors(agent_group_id) ON DELETE CASCADE,
        area_name       TEXT NOT NULL,
        station_code    TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, area_name),
        UNIQUE (agent_group_id, station_code)
      );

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
    `);
  },
};
