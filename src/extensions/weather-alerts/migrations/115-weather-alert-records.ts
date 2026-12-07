import type Database from 'better-sqlite3';

import type { Migration } from '../../../shared/db/migrations/index.js';

const WEATHER_RECORD_SCHEMA = `
  CREATE TABLE weather_monitors (
    agent_group_id        TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
    session_id            TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    notify_user_id        TEXT,
    enabled               INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    daily_hour_local      INTEGER NOT NULL DEFAULT 8 CHECK (daily_hour_local BETWEEN 0 AND 23),
    outage_after_minutes  INTEGER NOT NULL DEFAULT 20 CHECK (outage_after_minutes >= 1),
    last_success_at       TEXT,
    failure_started_at    TEXT,
    outage_notified_at    TEXT,
    last_daily_date       TEXT,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL
  );

  CREATE TABLE weather_source_locations (
    id                    INTEGER PRIMARY KEY,
    provider              TEXT NOT NULL,
    source_location_id    TEXT NOT NULL,
    latitude              REAL,
    longitude             REAL,
    provider_config_json  TEXT NOT NULL DEFAULT '{}',
    created_at            TEXT NOT NULL
  );
  CREATE UNIQUE INDEX weather_source_locations_identity
    ON weather_source_locations (provider, source_location_id, IFNULL(latitude, ''), IFNULL(longitude, ''),
                                 provider_config_json);

  CREATE TABLE weather_subscriptions (
    id              INTEGER PRIMARY KEY,
    agent_group_id  TEXT NOT NULL REFERENCES weather_monitors(agent_group_id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    location_id     INTEGER NOT NULL REFERENCES weather_source_locations(id),
    time_zone       TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    UNIQUE (agent_group_id, name)
  );

  CREATE TABLE weather_alert_sets (
    subscription_id  INTEGER NOT NULL REFERENCES weather_subscriptions(id) ON DELETE CASCADE,
    feed             TEXT NOT NULL CHECK (feed IN ('primary', 'backup')),
    observed_at      TEXT NOT NULL,
    PRIMARY KEY (subscription_id, feed)
  );

  CREATE TABLE weather_alerts (
    id             INTEGER PRIMARY KEY,
    source         TEXT NOT NULL,
    source_key     TEXT NOT NULL,
    identifier     TEXT NOT NULL,
    file           TEXT NOT NULL,
    area_name      TEXT NOT NULL,
    headline       TEXT NOT NULL,
    type           TEXT,
    level          TEXT,
    content        TEXT,
    source_url     TEXT NOT NULL,
    issued_at      TEXT,
    effective_at   TEXT,
    ends_at        TEXT,
    expires_at     TEXT,
    first_seen_at  TEXT NOT NULL,
    last_seen_at   TEXT NOT NULL,
    UNIQUE (source, source_key)
  );

  CREATE TABLE weather_subscription_alerts (
    subscription_id      INTEGER NOT NULL REFERENCES weather_subscriptions(id) ON DELETE CASCADE,
    feed                 TEXT NOT NULL CHECK (feed IN ('primary', 'backup')),
    alert_id             INTEGER NOT NULL REFERENCES weather_alerts(id),
    ordinal              INTEGER NOT NULL,
    coverage             TEXT CHECK (coverage IN ('local', 'nearby')),
    distance_km          REAL,
    follow_to_clearance  INTEGER CHECK (follow_to_clearance IN (0, 1)),
    snapshot_json        TEXT NOT NULL,
    first_seen_at        TEXT NOT NULL,
    last_seen_at         TEXT NOT NULL,
    ended_at             TEXT,
    end_reason           TEXT CHECK (end_reason IN ('cleared', 'replaced', 'source-switched', 'registration-changed')),
    PRIMARY KEY (subscription_id, feed, alert_id),
    CHECK ((ended_at IS NULL) = (end_reason IS NULL))
  );
  CREATE INDEX weather_subscription_alerts_active
    ON weather_subscription_alerts (subscription_id, feed, ordinal) WHERE ended_at IS NULL;
  CREATE INDEX weather_subscription_alerts_alert ON weather_subscription_alerts (alert_id);

  CREATE TABLE weather_alert_notifications (
    message_id       TEXT NOT NULL,
    subscription_id  INTEGER NOT NULL REFERENCES weather_subscriptions(id) ON DELETE CASCADE,
    feed             TEXT NOT NULL CHECK (feed IN ('primary', 'backup')),
    alert_id         INTEGER NOT NULL REFERENCES weather_alerts(id),
    change           TEXT NOT NULL CHECK (change IN ('issued', 'updated', 'cleared')),
    queued_at        TEXT NOT NULL,
    PRIMARY KEY (message_id, subscription_id, feed, alert_id)
  );
  CREATE INDEX weather_alert_notifications_alert ON weather_alert_notifications (alert_id, subscription_id);

  CREATE TABLE weather_source_health (
    id               INTEGER PRIMARY KEY,
    source           TEXT NOT NULL
                       CHECK (source IN ('china-weather-primary', 'china-weather-fallback', 'official', 'qweather-backup')),
    location_id      INTEGER REFERENCES weather_source_locations(id) ON DELETE CASCADE,
    failures         INTEGER NOT NULL DEFAULT 0,
    failed_since     TEXT,
    last_success_at  TEXT,
    alerted          INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX weather_source_health_identity ON weather_source_health (source, IFNULL(location_id, 0));

  CREATE TABLE weather_job_health (
    id               INTEGER PRIMARY KEY,
    job              TEXT NOT NULL CHECK (job IN ('process-monitor', 'render-current-map')),
    agent_group_id   TEXT NOT NULL REFERENCES weather_monitors(agent_group_id) ON DELETE CASCADE,
    subscription_id  INTEGER REFERENCES weather_subscriptions(id) ON DELETE CASCADE,
    failures         INTEGER NOT NULL DEFAULT 0,
    failed_since     TEXT,
    last_success_at  TEXT,
    alerted          INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX weather_job_health_identity
    ON weather_job_health (job, agent_group_id, IFNULL(subscription_id, 0));
`;

interface OldArea {
  agent_group_id: string;
  area_name: string;
  source_location_id: string;
  provider: string;
  latitude: number | null;
  longitude: number | null;
  time_zone: string | null;
  provider_config_json: string;
  created_at: string;
}

interface OldSet {
  agent_group_id: string;
  area_name: string;
  alerts_json: string;
  observed_at: string;
}

interface OldHealth {
  source: string;
  failures: number;
  failed_since: string | null;
  last_success_at: string | null;
  alerted: number;
}

type Alert = Record<string, unknown>;

function oldLocationKey(
  area: Pick<OldArea, 'provider' | 'source_location_id' | 'latitude' | 'longitude' | 'provider_config_json'>,
): string {
  return [
    area.provider,
    area.source_location_id,
    area.latitude ?? '',
    area.longitude ?? '',
    area.provider_config_json,
  ].join('\0');
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function observationTimes(
  alert: Alert,
  source: string,
): { issued: string | null; effective: string | null; ends: string | null; expires: string | null } {
  const times = alert.sourceTimes && typeof alert.sourceTimes === 'object' ? (alert.sourceTimes as Alert) : null;
  if (times) {
    return {
      issued: text(times.issued),
      effective: text(times.effective),
      ends: text(times.ends),
      expires: text(times.expires),
    };
  }
  const issued = text(alert.issuedAt);
  const second = text(alert.expiresAt);
  return source === 'china-weather'
    ? { issued, effective: null, ends: second, expires: null }
    : { issued, effective: null, ends: null, expires: second };
}

function alertSourceKey(alert: Alert): string {
  return (text(alert.identifier) || text(alert.file)) ?? '';
}

function upsertAlertObservation(db: Database.Database, source: string, alert: Alert, seenAt: string): number {
  const times = observationTimes(alert, source);
  const key = alertSourceKey(alert);
  db.prepare(
    `INSERT INTO weather_alerts
       (source, source_key, identifier, file, area_name, headline, type, level, content, source_url,
        issued_at, effective_at, ends_at, expires_at, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source, source_key) DO UPDATE SET
       identifier = excluded.identifier, file = excluded.file, area_name = excluded.area_name,
       headline = excluded.headline, type = excluded.type, level = excluded.level, content = excluded.content,
       source_url = excluded.source_url, issued_at = excluded.issued_at, effective_at = excluded.effective_at,
       ends_at = excluded.ends_at, expires_at = excluded.expires_at,
       first_seen_at = MIN(weather_alerts.first_seen_at, excluded.first_seen_at),
       last_seen_at = MAX(weather_alerts.last_seen_at, excluded.last_seen_at)`,
  ).run(
    source,
    key,
    text(alert.identifier) ?? '',
    text(alert.file) ?? '',
    text(alert.areaName) ?? '',
    text(alert.headline) ?? '',
    text(alert.type),
    text(alert.level),
    text(alert.content),
    text(alert.sourceUrl) ?? '',
    times.issued,
    times.effective,
    times.ends,
    times.expires,
    seenAt,
    seenAt,
  );
  return (
    db.prepare('SELECT id FROM weather_alerts WHERE source = ? AND source_key = ?').get(source, key) as { id: number }
  ).id;
}

function splitSnapshot(alert: Alert): { snapshot: Alert; follow: number | null } {
  if (!Object.hasOwn(alert, 'notificationSent')) return { snapshot: alert, follow: null };
  const { notificationSent, ...snapshot } = alert;
  return { snapshot, follow: notificationSent === true ? 1 : 0 };
}

function migrateSets(
  db: Database.Database,
  table: 'weather_alert_area_state' | 'weather_backup_area_state',
  feed: 'primary' | 'backup',
  subscriptions: ReadonlyMap<string, { id: number; provider: string }>,
): void {
  const rows = db.prepare(`SELECT agent_group_id, area_name, alerts_json, observed_at FROM ${table}`).all() as OldSet[];
  for (const row of rows) {
    const subscription = subscriptions.get(`${row.agent_group_id}\0${row.area_name}`);
    if (!subscription) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.alerts_json);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    db.prepare(`INSERT INTO weather_alert_sets (subscription_id, feed, observed_at) VALUES (?, ?, ?)`).run(
      subscription.id,
      feed,
      row.observed_at,
    );
    const byKey = new Map<string, Alert>();
    for (const alert of parsed as Alert[]) byKey.set(alertSourceKey(alert), alert);
    let ordinal = 0;
    for (const alert of byKey.values()) {
      const source = text(alert.sourceProvider) ?? subscription.provider;
      const alertId = upsertAlertObservation(db, source, alert, row.observed_at);
      const { snapshot, follow } = splitSnapshot(alert);
      db.prepare(
        `INSERT INTO weather_subscription_alerts
           (subscription_id, feed, alert_id, ordinal, coverage, distance_km, follow_to_clearance, snapshot_json,
            first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        subscription.id,
        feed,
        alertId,
        ordinal++,
        alert.coverage === 'local' || alert.coverage === 'nearby' ? alert.coverage : null,
        typeof alert.distanceKm === 'number' ? alert.distanceKm : null,
        follow,
        JSON.stringify(snapshot),
        row.observed_at,
        row.observed_at,
      );
    }
  }
}

function migrateHealth(
  db: Database.Database,
  locationByKey: ReadonlyMap<string, number>,
  subscriptionsByName: ReadonlyMap<string, Array<{ id: number; agentGroupId: string }>>,
): void {
  const rows = db
    .prepare('SELECT source, failures, failed_since, last_success_at, alerted FROM weather_source_health_old')
    .all() as OldHealth[];
  const insertSource = db.prepare(
    `INSERT OR IGNORE INTO weather_source_health (source, location_id, failures, failed_since, last_success_at, alerted)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertJob = db.prepare(
    `INSERT OR IGNORE INTO weather_job_health
       (job, agent_group_id, subscription_id, failures, failed_since, last_success_at, alerted)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const hasMonitor = db.prepare('SELECT 1 FROM weather_monitors WHERE agent_group_id = ?');
  for (const row of rows) {
    const counts = [row.failures, row.failed_since, row.last_success_at, row.alerted] as const;
    if (row.source === 'china-weather-primary' || row.source === 'china-weather-fallback') {
      insertSource.run(row.source, null, ...counts);
    } else if (row.source.startsWith('qweather:')) {
      const locationId = locationByKey.get(row.source.slice('qweather:'.length));
      if (locationId !== undefined) insertSource.run('qweather-backup', locationId, ...counts);
    } else if (row.source.startsWith('map:')) {
      for (const subscription of subscriptionsByName.get(row.source.slice('map:'.length)) ?? [])
        insertJob.run('render-current-map', subscription.agentGroupId, subscription.id, ...counts);
    } else if (row.source.startsWith('processing:')) {
      const group = row.source.slice('processing:'.length);
      if (hasMonitor.get(group)) insertJob.run('process-monitor', group, null, ...counts);
    } else {
      const locationId = locationByKey.get(row.source);
      if (locationId !== undefined) insertSource.run('official', locationId, ...counts);
    }
  }
}

export const migration115MoveWeatherAlertsToSubscriptionTables: Migration = {
  version: 115,
  name: 'weather-alert-records',
  up(db: Database.Database) {
    db.exec('ALTER TABLE weather_source_health RENAME TO weather_source_health_old');
    db.exec(WEATHER_RECORD_SCHEMA);

    db.exec(`
      INSERT INTO weather_monitors
        (agent_group_id, session_id, notify_user_id, enabled, daily_hour_local, outage_after_minutes,
         last_success_at, failure_started_at, outage_notified_at, last_daily_date, created_at, updated_at)
      SELECT agent_group_id, session_id, notify_user_id, enabled, daily_hour_local, outage_after_minutes,
             last_success_at, failure_started_at, outage_notified_at, last_daily_date, created_at, updated_at
        FROM weather_alert_monitors;
    `);

    const areas = db
      .prepare(
        `SELECT agent_group_id, area_name, source_location_id, provider, latitude, longitude, time_zone,
                provider_config_json, created_at
           FROM weather_alert_areas ORDER BY created_at, agent_group_id, area_name`,
      )
      .all() as OldArea[];
    const locationByKey = new Map<string, number>();
    const subscriptions = new Map<string, { id: number; provider: string }>();
    const subscriptionsByName = new Map<string, Array<{ id: number; agentGroupId: string }>>();
    for (const area of areas) {
      const key = oldLocationKey(area);
      let locationId = locationByKey.get(key);
      if (locationId === undefined) {
        locationId = Number(
          db
            .prepare(
              `INSERT INTO weather_source_locations
                 (provider, source_location_id, latitude, longitude, provider_config_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              area.provider,
              area.source_location_id,
              area.latitude,
              area.longitude,
              area.provider_config_json,
              area.created_at,
            ).lastInsertRowid,
        );
        locationByKey.set(key, locationId);
      }
      const id = Number(
        db
          .prepare(
            `INSERT INTO weather_subscriptions (agent_group_id, name, location_id, time_zone, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(area.agent_group_id, area.area_name, locationId, area.time_zone, area.created_at, area.created_at)
          .lastInsertRowid,
      );
      subscriptions.set(`${area.agent_group_id}\0${area.area_name}`, { id, provider: area.provider });
      subscriptionsByName.set(area.area_name, [
        ...(subscriptionsByName.get(area.area_name) ?? []),
        { id, agentGroupId: area.agent_group_id },
      ]);
    }

    migrateSets(db, 'weather_alert_area_state', 'primary', subscriptions);
    migrateSets(db, 'weather_backup_area_state', 'backup', subscriptions);
    migrateHealth(db, locationByKey, subscriptionsByName);

    db.exec(`
      DROP TABLE weather_source_health_old;
      DROP TABLE weather_backup_area_state;
      DROP TABLE weather_alert_area_state;
      DROP TABLE weather_alert_areas;
      DROP TABLE weather_alert_monitors;
    `);
  },
};
