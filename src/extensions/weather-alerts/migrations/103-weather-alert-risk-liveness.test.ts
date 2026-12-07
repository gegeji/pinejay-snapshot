import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration103AddDailyHealthCheckAndRetuneWeatherPolling } from './103-weather-alert-risk-liveness.js';

describe('weather alert risk and liveness migration', () => {
  it('adds the evening receipt state and shortens the legacy outage window', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE weather_alert_monitors (
        agent_group_id TEXT PRIMARY KEY,
        poll_interval_minutes INTEGER NOT NULL DEFAULT 5,
        outage_after_minutes INTEGER NOT NULL DEFAULT 180
      );
      INSERT INTO weather_alert_monitors (agent_group_id, poll_interval_minutes, outage_after_minutes)
      VALUES ('legacy', 5, 180), ('custom', 10, 45);
    `);

    migration103AddDailyHealthCheckAndRetuneWeatherPolling.up(db);

    expect(
      db
        .prepare(
          `SELECT agent_group_id, poll_interval_minutes, outage_after_minutes,
                health_hour_local, last_health_date
           FROM weather_alert_monitors ORDER BY agent_group_id`,
        )
        .all(),
    ).toEqual([
      {
        agent_group_id: 'custom',
        poll_interval_minutes: 10,
        outage_after_minutes: 45,
        health_hour_local: 20,
        last_health_date: null,
      },
      {
        agent_group_id: 'legacy',
        poll_interval_minutes: 15,
        outage_after_minutes: 20,
        health_hour_local: 20,
        last_health_date: null,
      },
    ]);
    db.close();
  });
});
