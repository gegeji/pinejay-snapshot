import { createHash } from 'node:crypto';

import { getDb } from '../../shared/db/connection.js';
import type {
  NormalizedWeatherAlert,
  WeatherAlertSubscriptionRow,
  WeatherAlertAreaState,
  WeatherAlertFeed,
  WeatherAlertLocationInput,
  WeatherAlertMonitor,
  WeatherAlertMonitorRow,
  WeatherAlertTransitionKind,
} from './types.js';

const FRESH_STATE_MS = 30 * 60_000;

function isoNow(): string {
  return new Date().toISOString();
}

export function fingerprintAlerts(alerts: readonly NormalizedWeatherAlert[]): string {
  const canonical = [...alerts]
    .sort((a, b) => `${a.identifier}\0${a.file}`.localeCompare(`${b.identifier}\0${b.file}`))
    .map((alert) => ({
      identifier: alert.identifier,
      file: alert.file,
      areaName: alert.areaName,
      reference: alert.reference,
      headline: alert.headline,
      type: alert.type,
      level: alert.level,
      issuedAt: alert.issuedAt,
      expiresAt: alert.expiresAt,
      content: alert.content,
      coverage: alert.coverage ?? 'local',
      distanceKm: alert.distanceKm ?? null,
    }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function alertSourceKey(alert: Pick<NormalizedWeatherAlert, 'identifier' | 'file'>): string {
  return alert.identifier || alert.file;
}

const AREA_COLUMNS = `
  s.id AS subscription_id, s.location_id, s.agent_group_id, s.name AS area_name, l.source_location_id,
  l.provider, l.latitude, l.longitude, s.time_zone, l.provider_config_json, s.created_at`;

function listAreas(agentGroupId: string): WeatherAlertSubscriptionRow[] {
  return getDb()
    .prepare(
      `SELECT ${AREA_COLUMNS}
         FROM weather_subscriptions s JOIN weather_source_locations l ON l.id = s.location_id
        WHERE s.agent_group_id = ?
        ORDER BY s.created_at, s.name`,
    )
    .all(agentGroupId) as WeatherAlertSubscriptionRow[];
}

export function listWeatherAlertMonitors(): WeatherAlertMonitor[] {
  const monitors = getDb()
    .prepare(`SELECT * FROM weather_monitors WHERE enabled = 1 ORDER BY agent_group_id`)
    .all() as WeatherAlertMonitorRow[];
  return monitors.map((monitor) => ({ ...monitor, areas: listAreas(monitor.agent_group_id) }));
}

export function getWeatherAlertMonitor(agentGroupId: string): WeatherAlertMonitor | null {
  const monitor = getDb().prepare(`SELECT * FROM weather_monitors WHERE agent_group_id = ?`).get(agentGroupId) as
    WeatherAlertMonitorRow | undefined;
  return monitor ? { ...monitor, areas: listAreas(agentGroupId) } : null;
}

export function upsertWeatherAlertMonitor(input: {
  agentGroupId: string;
  sessionId: string;
  notifyUserId: string | null;
  initialDailyDate?: string | null;
}): void {
  const now = isoNow();
  getDb()
    .prepare(
      `INSERT INTO weather_monitors
         (agent_group_id, session_id, notify_user_id, enabled, last_daily_date, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(agent_group_id) DO UPDATE SET
         session_id = excluded.session_id,
         notify_user_id = COALESCE(excluded.notify_user_id, weather_monitors.notify_user_id),
         enabled = 1,
         updated_at = excluded.updated_at`,
    )
    .run(input.agentGroupId, input.sessionId, input.notifyUserId, input.initialDailyDate ?? null, now, now);
}

function findOrCreateLocation(input: WeatherAlertLocationInput, providerConfigJson: string): number {
  const db = getDb();
  const latitude = input.latitude ?? null;
  const longitude = input.longitude ?? null;
  const existing = db
    .prepare(
      `SELECT id FROM weather_source_locations
        WHERE provider = ? AND source_location_id = ?
          AND IFNULL(latitude, '') = IFNULL(?, '') AND IFNULL(longitude, '') = IFNULL(?, '')
          AND provider_config_json = ?`,
    )
    .get(input.provider, input.sourceLocationId, latitude, longitude, providerConfigJson) as { id: number } | undefined;
  if (existing) return existing.id;
  return Number(
    db
      .prepare(
        `INSERT INTO weather_source_locations
           (provider, source_location_id, latitude, longitude, provider_config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.provider, input.sourceLocationId, latitude, longitude, providerConfigJson, isoNow()).lastInsertRowid,
  );
}

function deleteUnusedLocations(): void {
  getDb()
    .prepare(`DELETE FROM weather_source_locations WHERE id NOT IN (SELECT location_id FROM weather_subscriptions)`)
    .run();
}

function endActiveAlerts(
  subscriptionId: number,
  feed: WeatherAlertFeed,
  reason: 'source-switched' | 'registration-changed',
  at: string,
  extraWhere = '',
): void {
  getDb()
    .prepare(
      `UPDATE weather_subscription_alerts SET ended_at = ?, end_reason = ?
        WHERE subscription_id = ? AND feed = ? AND ended_at IS NULL ${extraWhere}`,
    )
    .run(at, reason, subscriptionId, feed);
}

export function endAlertSet(
  subscriptionId: number,
  feed: WeatherAlertFeed,
  reason: 'source-switched' | 'registration-changed',
  at: string,
): void {
  const db = getDb();
  db.transaction(() => {
    endActiveAlerts(subscriptionId, feed, reason, at);
    db.prepare(`DELETE FROM weather_alert_sets WHERE subscription_id = ? AND feed = ?`).run(subscriptionId, feed);
  })();
}

export function addWeatherAlertLocation(agentGroupId: string, input: WeatherAlertLocationInput): void {
  const db = getDb();
  const providerConfigJson = JSON.stringify(input.providerConfig ?? {});
  const update = db.transaction(() => {
    const now = isoNow();
    const prior = db
      .prepare(
        `SELECT s.id, l.source_location_id, l.provider, l.latitude, l.longitude, l.provider_config_json
           FROM weather_subscriptions s JOIN weather_source_locations l ON l.id = s.location_id
          WHERE s.agent_group_id = ? AND s.name = ?`,
      )
      .get(agentGroupId, input.areaName) as
      | {
          id: number;
          source_location_id: string;
          provider: string;
          latitude: number | null;
          longitude: number | null;
          provider_config_json: string;
        }
      | undefined;
    const locationId = findOrCreateLocation(input, providerConfigJson);
    if (!prior) {
      db.prepare(
        `INSERT INTO weather_subscriptions (agent_group_id, name, location_id, time_zone, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(agentGroupId, input.areaName, locationId, input.timeZone ?? null, now, now);
      return;
    }
    db.prepare(`UPDATE weather_subscriptions SET location_id = ?, time_zone = ?, updated_at = ? WHERE id = ?`).run(
      locationId,
      input.timeZone ?? null,
      now,
      prior.id,
    );
    const geometryChanged =
      prior.latitude !== (input.latitude ?? null) ||
      prior.longitude !== (input.longitude ?? null) ||
      prior.provider_config_json !== providerConfigJson;
    const sourceIdentityChanged =
      prior.provider !== input.provider ||
      prior.source_location_id !== input.sourceLocationId ||
      (input.provider !== 'china-weather' && geometryChanged);
    if (sourceIdentityChanged) {
      for (const feed of ['primary', 'backup'] as const) endAlertSet(prior.id, feed, 'registration-changed', now);
    } else if (input.provider === 'china-weather' && geometryChanged) {
      endActiveAlerts(prior.id, 'primary', 'registration-changed', now, `AND coverage = 'nearby'`);
    }
    deleteUnusedLocations();
  });
  update.immediate();
}

export function addWeatherAlertArea(
  agentGroupId: string,
  areaName: string,
  stationCode: string,
  options: { latitude?: number | null; longitude?: number | null; nearbyRadiusKm?: number } = {},
): void {
  addWeatherAlertLocation(agentGroupId, {
    areaName,
    provider: 'china-weather',
    sourceLocationId: stationCode,
    latitude: options.latitude ?? null,
    longitude: options.longitude ?? null,
    timeZone: 'Asia/Shanghai',
    providerConfig: options.nearbyRadiusKm === undefined ? undefined : { nearbyRadiusKm: options.nearbyRadiusKm },
  });
}

export function removeWeatherAlertArea(agentGroupId: string, areaName: string): number {
  const db = getDb();
  return db.transaction(() => {
    const changes = db
      .prepare(`DELETE FROM weather_subscriptions WHERE agent_group_id = ? AND name = ?`)
      .run(agentGroupId, areaName).changes;
    deleteUnusedLocations();
    return changes;
  })();
}

function subscriptionId(agentGroupId: string, areaName: string): number | null {
  const row = getDb()
    .prepare(`SELECT id FROM weather_subscriptions WHERE agent_group_id = ? AND name = ?`)
    .get(agentGroupId, areaName) as { id: number } | undefined;
  return row?.id ?? null;
}

export function readConfirmedAlerts(subscription: number, feed: WeatherAlertFeed): WeatherAlertAreaState | null {
  const db = getDb();
  const set = db
    .prepare(`SELECT observed_at FROM weather_alert_sets WHERE subscription_id = ? AND feed = ?`)
    .get(subscription, feed) as { observed_at: string } | undefined;
  if (!set) return null;
  const rows = db
    .prepare(
      `SELECT snapshot_json, follow_to_clearance FROM weather_subscription_alerts
        WHERE subscription_id = ? AND feed = ? AND ended_at IS NULL
        ORDER BY ordinal`,
    )
    .all(subscription, feed) as Array<{ snapshot_json: string; follow_to_clearance: number | null }>;
  const alerts = rows.map((row) => {
    const snapshot = JSON.parse(row.snapshot_json) as NormalizedWeatherAlert;
    return row.follow_to_clearance === null
      ? snapshot
      : { ...snapshot, notificationSent: row.follow_to_clearance === 1 };
  });
  return { alerts, observedAt: set.observed_at };
}

export function hasAlertSet(subscription: number, feed: WeatherAlertFeed): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM weather_alert_sets WHERE subscription_id = ? AND feed = ?`)
    .get(subscription, feed);
}

export function readWeatherAlertAreaState(
  agentGroupId: string,
  areaName: string,
  backup = false,
): WeatherAlertAreaState | null {
  const id = subscriptionId(agentGroupId, areaName);
  return id === null ? null : readConfirmedAlerts(id, backup ? 'backup' : 'primary');
}

export interface AlertSetCommit {
  subscriptionId: number;
  feed: WeatherAlertFeed;
  defaultSource: string;
  alerts: readonly NormalizedWeatherAlert[];
  observedAt: string;
  replacedKeys?: ReadonlySet<string>;
  notification?: {
    messageId: string;
    changes: ReadonlyArray<{ change: WeatherAlertTransitionKind; alert: NormalizedWeatherAlert }>;
  };
}

function observationTimes(
  alert: NormalizedWeatherAlert,
  source: string,
): { issued: string | null; effective: string | null; ends: string | null; expires: string | null } {
  if (alert.sourceTimes) {
    return {
      issued: alert.sourceTimes.issued ?? null,
      effective: alert.sourceTimes.effective ?? null,
      ends: alert.sourceTimes.ends ?? null,
      expires: alert.sourceTimes.expires ?? null,
    };
  }
  return source === 'china-weather'
    ? { issued: alert.issuedAt, effective: null, ends: alert.expiresAt, expires: null }
    : { issued: alert.issuedAt, effective: null, ends: null, expires: alert.expiresAt };
}

function upsertObservation(source: string, alert: NormalizedWeatherAlert, seenAt: string): number {
  const db = getDb();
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
       last_seen_at = MAX(weather_alerts.last_seen_at, excluded.last_seen_at)`,
  ).run(
    source,
    key,
    alert.identifier,
    alert.file,
    alert.areaName,
    alert.headline,
    alert.type,
    alert.level,
    alert.content,
    alert.sourceUrl,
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

function alertIdFor(source: string, alert: NormalizedWeatherAlert): number | null {
  const row = getDb()
    .prepare('SELECT id FROM weather_alerts WHERE source = ? AND source_key = ?')
    .get(source, alertSourceKey(alert)) as { id: number } | undefined;
  return row?.id ?? null;
}

export function commitAlertSet(input: AlertSetCommit): void {
  const db = getDb();
  const sourceOf = (alert: NormalizedWeatherAlert) => alert.sourceProvider ?? input.defaultSource;
  db.transaction(() => {
    const prior = db
      .prepare(
        `SELECT sa.alert_id, a.source_key FROM weather_subscription_alerts sa
           JOIN weather_alerts a ON a.id = sa.alert_id
          WHERE sa.subscription_id = ? AND sa.feed = ? AND sa.ended_at IS NULL`,
      )
      .all(input.subscriptionId, input.feed) as Array<{ alert_id: number; source_key: string }>;
    const byKey = new Map<string, NormalizedWeatherAlert>();
    for (const alert of input.alerts) byKey.set(alertSourceKey(alert), alert);
    const present = new Set<number>();
    let ordinal = 0;
    for (const alert of byKey.values()) {
      const alertId = upsertObservation(sourceOf(alert), alert, input.observedAt);
      present.add(alertId);
      const { notificationSent, ...snapshot } = alert;
      const follow = Object.hasOwn(alert, 'notificationSent') ? (notificationSent === true ? 1 : 0) : null;
      db.prepare(
        `INSERT INTO weather_subscription_alerts
           (subscription_id, feed, alert_id, ordinal, coverage, distance_km, follow_to_clearance, snapshot_json,
            first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, feed, alert_id) DO UPDATE SET
           ordinal = excluded.ordinal, coverage = excluded.coverage, distance_km = excluded.distance_km,
           follow_to_clearance = excluded.follow_to_clearance, snapshot_json = excluded.snapshot_json,
           last_seen_at = excluded.last_seen_at, ended_at = NULL, end_reason = NULL`,
      ).run(
        input.subscriptionId,
        input.feed,
        alertId,
        ordinal++,
        alert.coverage ?? null,
        alert.distanceKm ?? null,
        follow,
        JSON.stringify(snapshot),
        input.observedAt,
        input.observedAt,
      );
    }
    const end = db.prepare(
      `UPDATE weather_subscription_alerts SET ended_at = ?, end_reason = ?
        WHERE subscription_id = ? AND feed = ? AND alert_id = ?`,
    );
    for (const row of prior) {
      if (present.has(row.alert_id)) continue;
      end.run(
        input.observedAt,
        input.replacedKeys?.has(row.source_key) ? 'replaced' : 'cleared',
        input.subscriptionId,
        input.feed,
        row.alert_id,
      );
    }
    if (input.notification) {
      const log = db.prepare(
        `INSERT OR IGNORE INTO weather_alert_notifications
           (message_id, subscription_id, feed, alert_id, change, queued_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const { change, alert } of input.notification.changes) {
        const alertId = alertIdFor(sourceOf(alert), alert);
        if (alertId !== null)
          log.run(input.notification.messageId, input.subscriptionId, input.feed, alertId, change, input.observedAt);
      }
    }
    db.prepare(
      `INSERT INTO weather_alert_sets (subscription_id, feed, observed_at) VALUES (?, ?, ?)
       ON CONFLICT (subscription_id, feed) DO UPDATE SET observed_at = excluded.observed_at`,
    ).run(input.subscriptionId, input.feed, input.observedAt);
  })();
}

export function writeWeatherAlertAreaState(
  agentGroupId: string,
  areaName: string,
  alerts: readonly NormalizedWeatherAlert[],
  observedAt: string,
  backup = false,
): void {
  const row = getDb()
    .prepare(
      `SELECT s.id, l.provider FROM weather_subscriptions s JOIN weather_source_locations l ON l.id = s.location_id
        WHERE s.agent_group_id = ? AND s.name = ?`,
    )
    .get(agentGroupId, areaName) as { id: number; provider: string } | undefined;
  if (!row) throw new Error(`No weather subscription ${areaName} for ${agentGroupId}`);
  commitAlertSet({
    subscriptionId: row.id,
    feed: backup ? 'backup' : 'primary',
    defaultSource: row.provider,
    alerts,
    observedAt,
  });
}

export function recordWeatherFetchSuccess(agentGroupId: string, at: string): void {
  getDb()
    .prepare(
      `UPDATE weather_monitors
          SET last_success_at = ?, failure_started_at = NULL,
              outage_notified_at = NULL, updated_at = ?
        WHERE agent_group_id = ?`,
    )
    .run(at, at, agentGroupId);
}

export function readFreshWeatherAlertAreaState(
  agentGroupId: string,
  areaName: string,
  now = Date.now(),
): { state: WeatherAlertAreaState; backup: boolean } | null {
  for (const backup of [false, true]) {
    const state = readWeatherAlertAreaState(agentGroupId, areaName, backup);
    const age = state ? now - Date.parse(state.observedAt) : Infinity;
    if (state && age >= 0 && age <= FRESH_STATE_MS) return { state, backup };
  }
  return null;
}

export function recordWeatherFetchFailure(
  agentGroupId: string,
  at: string,
): { failureStartedAt: string; outageNotifiedAt: string | null } | null {
  getDb()
    .prepare(
      `UPDATE weather_monitors
          SET failure_started_at = COALESCE(failure_started_at, ?), updated_at = ?
        WHERE agent_group_id = ?`,
    )
    .run(at, at, agentGroupId);
  const row = getDb()
    .prepare(`SELECT failure_started_at, outage_notified_at FROM weather_monitors WHERE agent_group_id = ?`)
    .get(agentGroupId) as { failure_started_at: string; outage_notified_at: string | null } | undefined;
  return row ? { failureStartedAt: row.failure_started_at, outageNotifiedAt: row.outage_notified_at } : null;
}

export function recordWeatherOutageNotified(agentGroupId: string, at: string): void {
  getDb()
    .prepare(`UPDATE weather_monitors SET outage_notified_at = ?, updated_at = ? WHERE agent_group_id = ?`)
    .run(at, at, agentGroupId);
}

export function recordWeatherDailyEnqueued(agentGroupId: string, localDate: string, at: string): void {
  getDb()
    .prepare(`UPDATE weather_monitors SET last_daily_date = ?, updated_at = ? WHERE agent_group_id = ?`)
    .run(localDate, at, agentGroupId);
}

export interface RainNoticeRow {
  id: number;
  area_name: string;
  kind: 'digest' | 'reminder';
  message_id: string;
  start_at: string;
  end_at: string;
  peak_mm: number;
}

export function recordRainNotice(input: {
  agentGroupId: string;
  areaName: string;
  localDate: string;
  kind: 'digest' | 'reminder';
  messageId: string;
  startAt: number;
  endAt: number;
  mm: number;
  peakMm: number;
  maxProbability: number | null;
  sentAt: string;
}): void {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO weather_rain_notices
         (agent_group_id, area_name, local_date, kind, message_id, start_at, end_at, mm, peak_mm, max_probability, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.agentGroupId,
      input.areaName,
      input.localDate,
      input.kind,
      input.messageId,
      new Date(input.startAt).toISOString(),
      new Date(input.endAt).toISOString(),
      input.mm,
      input.peakMm,
      input.maxProbability,
      input.sentAt,
    );
}

export function readRainNotices(agentGroupId: string, localDate: string): RainNoticeRow[] {
  return getDb()
    .prepare(
      `SELECT id, area_name, kind, message_id, start_at, end_at, peak_mm
         FROM weather_rain_notices WHERE agent_group_id = ? AND local_date = ? ORDER BY id`,
    )
    .all(agentGroupId, localDate) as RainNoticeRow[];
}

export function recordRainNoticeRead(id: number, at: string, mm: number): void {
  getDb().prepare(`UPDATE weather_rain_notices SET last_read_at = ?, last_read_mm = ? WHERE id = ?`).run(at, mm, id);
}

export interface DigestDayLine {
  kind: string;
  day?: string;
  text: string;
}

export interface DigestDayRow {
  areaName: string;
  localDate: string;
  highC: number | null;
  lowC: number | null;
  lines: DigestDayLine[];
  writtenBy: 'editor' | 'thresholds';
}

export function recordDigestDay(input: {
  agentGroupId: string;
  areaName: string;
  localDate: string;
  highC: number | null;
  lowC: number | null;
  lines: readonly DigestDayLine[];
  writtenBy: 'editor' | 'thresholds';
  messageId: string;
  sentAt: string;
}): void {
  getDb()
    .prepare(
      `INSERT INTO weather_digest_days
         (agent_group_id, area_name, local_date, high_c, low_c, lines_json, written_by, message_id, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_group_id, area_name, local_date) DO UPDATE SET
         high_c = excluded.high_c, low_c = excluded.low_c, lines_json = excluded.lines_json,
         written_by = excluded.written_by, message_id = excluded.message_id, sent_at = excluded.sent_at`,
    )
    .run(
      input.agentGroupId,
      input.areaName,
      input.localDate,
      input.highC,
      input.lowC,
      JSON.stringify(input.lines),
      input.writtenBy,
      input.messageId,
      input.sentAt,
    );
}

interface DigestDayDbRow {
  area_name: string;
  local_date: string;
  high_c: number | null;
  low_c: number | null;
  lines_json: string;
  written_by: 'editor' | 'thresholds';
}

function digestDayRow(row: DigestDayDbRow): DigestDayRow {
  let lines: DigestDayLine[] = [];
  try {
    const parsed = JSON.parse(row.lines_json) as unknown;
    if (Array.isArray(parsed))
      lines = parsed.filter(
        (line): line is DigestDayLine =>
          !!line && typeof line === 'object' && typeof line.kind === 'string' && typeof line.text === 'string',
      );
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch {
    lines = [];
  }
  return {
    areaName: row.area_name,
    localDate: row.local_date,
    highC: row.high_c,
    lowC: row.low_c,
    lines,
    writtenBy: row.written_by,
  };
}

export function readDigestDays(
  agentGroupId: string,
  areaName: string,
  fromDate: string,
  toDate: string,
): DigestDayRow[] {
  const rows = getDb()
    .prepare(
      `SELECT area_name, local_date, high_c, low_c, lines_json, written_by FROM weather_digest_days
        WHERE agent_group_id = ? AND area_name = ? AND local_date >= ? AND local_date <= ?
        ORDER BY local_date`,
    )
    .all(agentGroupId, areaName, fromDate, toDate) as DigestDayDbRow[];
  return rows.map(digestDayRow);
}
