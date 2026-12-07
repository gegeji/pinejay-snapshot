import type { Migration } from '../../../shared/db/migrations/index.js';

export const migration108CreateWeatherSourceHealthAndBudgets: Migration = {
  version: 108,
  name: 'weather-source-health-budget',
  up(db) {
    db.exec(`
      CREATE TABLE weather_backup_area_state (
        agent_group_id TEXT NOT NULL,
        area_name TEXT NOT NULL,
        alerts_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        PRIMARY KEY (agent_group_id, area_name),
        FOREIGN KEY (agent_group_id, area_name)
          REFERENCES weather_alert_areas(agent_group_id, area_name) ON DELETE CASCADE
      );
      CREATE TABLE weather_source_health (
        source TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        failed_since TEXT,
        last_success_at TEXT,
        alerted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE weather_request_budgets (
        account TEXT NOT NULL,
        month TEXT NOT NULL,
        used INTEGER NOT NULL CHECK (used >= 0),
        warned INTEGER NOT NULL DEFAULT 0,
        stopped INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account, month)
      );
      CREATE TABLE weather_request_daily (
        account TEXT NOT NULL,
        day TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        stopped INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account, day)
      );
    `);
  },
};
