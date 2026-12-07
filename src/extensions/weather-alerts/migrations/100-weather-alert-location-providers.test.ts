import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration099CreateWeatherAlertMonitors } from './099-weather-alert-monitor.js';
import { migration100AddWeatherAreaLocationProviders } from './100-weather-alert-location-providers.js';
import { migration101AddWeatherAreaProviderConfig } from './101-weather-alert-provider-config.js';
import { migration102AllowWeatherAreasToShareSourceLocation } from './102-weather-alert-shared-source-locations.js';

describe('weather provider migration', () => {
  it('preserves China registrations and their dedupe state', () => {
    const db = new Database(':memory:');
    try {
      db.pragma('foreign_keys = ON');
      db.exec(`
        CREATE TABLE agent_groups (id TEXT PRIMARY KEY);
        CREATE TABLE sessions (id TEXT PRIMARY KEY);
        INSERT INTO agent_groups (id) VALUES ('weather-agent');
        INSERT INTO sessions (id) VALUES ('weather-session');
      `);
      migration099CreateWeatherAlertMonitors.up(db);
      const now = '2026-08-26T00:00:00.000Z';
      db.prepare(
        `INSERT INTO weather_alert_monitors
           (agent_group_id, session_id, channel_type, platform_id, created_at, updated_at)
         VALUES ('weather-agent', 'weather-session', 'telegram', 'telegram:-1001', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO weather_alert_areas (agent_group_id, area_name, station_code, created_at)
         VALUES ('weather-agent', '广东省广州市南沙区', '101280112', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO weather_alert_area_state
           (agent_group_id, area_name, alerts_json, fingerprint, observed_at)
         VALUES ('weather-agent', '广东省广州市南沙区', '[]', 'empty', ?)`,
      ).run(now);

      migration100AddWeatherAreaLocationProviders.up(db);
      migration101AddWeatherAreaProviderConfig.up(db);
      migration102AllowWeatherAreasToShareSourceLocation.up(db);

      expect(db.prepare(`SELECT * FROM weather_alert_areas`).get()).toMatchObject({
        area_name: '广东省广州市南沙区',
        source_location_id: '101280112',
        provider: 'china-weather',
        latitude: null,
        longitude: null,
        provider_config_json: '{}',
      });
      expect(db.prepare(`SELECT fingerprint FROM weather_alert_area_state`).get()).toEqual({ fingerprint: 'empty' });

      db.prepare(
        `INSERT INTO weather_alert_areas
           (agent_group_id, area_name, source_location_id, provider, provider_config_json, created_at)
         VALUES ('weather-agent', '德国柏林', 'germany', 'meteoalarm', '{"matchTerms":["Berlin"]}', ?),
                ('weather-agent', '德国慕尼黑', 'germany', 'meteoalarm', '{"matchTerms":["München"]}', ?)`,
      ).run(now, now);
      expect(
        db.prepare(`SELECT count(*) AS count FROM weather_alert_areas WHERE source_location_id = 'germany'`).get(),
      ).toEqual({ count: 2 });
    } finally {
      db.close();
    }
  });
});
