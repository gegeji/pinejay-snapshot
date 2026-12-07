import { log } from '../../shared/log.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';
import { enqueueWeatherAlertSummary, enqueueWeatherDailySummary, deliverWeatherOutageNotice } from './delivery.js';
import { enqueueWeatherRainReminders } from './rain-reminders.js';
import { fetchNwsAlerts } from './nws-source.js';
import { fetchWeatherProviderAlerts } from './provider-registry.js';
import { parseWeatherProviderConfig } from './provider-config.js';
import { enrichOfficialAlert, fetchOfficialAlertList, type WeatherSourceDeps } from './sources.js';
import {
  alertSourceKey,
  commitAlertSet,
  endAlertSet,
  hasAlertSet,
  listWeatherAlertMonitors,
  readConfirmedAlerts,
  recordWeatherDailyEnqueued,
  recordWeatherFetchFailure,
  recordWeatherFetchSuccess,
  recordWeatherOutageNotified,
} from './store.js';
import { diffWeatherAlerts } from './transitions.js';
import { weatherInstall } from './host-context.js';
import { getWeatherNeighborhood } from './map-geography.js';
import { warningCoversRegisteredArea, matchedWeatherPlaces } from './map-coverage.js';
import { drainWeatherMapRenders } from './map-renderer.js';
import { recordWeatherJobResult, recordWeatherSourceResult } from './health.js';
import { fetchQWeatherWarnings } from './qweather-source.js';
import { readQWeatherConfig } from './qweather-client.js';
import { warningSeverity } from './assets/visuals.mjs';
import type { WeatherNeighborhood } from './map-types.js';
import type {
  NormalizedWeatherAlert,
  OfficialAlertListItem,
  WeatherAlertAreaRow,
  WeatherAlertFeed,
  WeatherAlertMonitor,
  WeatherAlertSubscriptionRow,
  WeatherAlertTransition,
} from './types.js';

export const WEATHER_POLL_MINUTES = 15;
const WEATHER_POLL_INTERVAL_MS = WEATHER_POLL_MINUTES * 60_000;
const NEARBY_SEVERE_WARNING = /(强对流|雷雨大风|暴雨|雷电|冰雹|龙卷|台风|大风)/;
const alreadyStopped = Promise.resolve();
const RAIN_READ_INTERVAL_MS = 29 * 60_000;
const RAIN_REMINDER_LAST_HOUR = 23;
const lastRainRead = new Map<string, number>();

let periodicTask: NonOverlappingPeriodicTask | null = null;
let tickAbort: AbortController | null = null;

export interface WeatherWorkerDeps extends WeatherSourceDeps {
  now?: () => Date;
  deliverOutageNotice?: typeof deliverWeatherOutageNotice;
  fetchAlertList?: typeof fetchOfficialAlertList;
  fetchBackupWarnings?: typeof fetchQWeatherWarnings;
  enrichAlert?: typeof enrichOfficialAlert;
  fetchNwsAlerts?: typeof fetchNwsAlerts;
  fetchProviderAlerts?: typeof fetchWeatherProviderAlerts;
  enqueueAlertSummary?: (
    ...args: Parameters<typeof enqueueWeatherAlertSummary>
  ) => ReturnType<typeof enqueueWeatherAlertSummary> | Awaited<ReturnType<typeof enqueueWeatherAlertSummary>>;
  enqueueDailySummary?: (
    ...args: Parameters<typeof enqueueWeatherDailySummary>
  ) => ReturnType<typeof enqueueWeatherDailySummary> | Awaited<ReturnType<typeof enqueueWeatherDailySummary>>;
  resolveNeighborhood?: typeof getWeatherNeighborhood;
  enqueueRainReminders?: typeof enqueueWeatherRainReminders;
}

function localDateHour(now: Date): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: weatherInstall.get().timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '';
  return { date: `${value('year')}-${value('month')}-${value('day')}`, hour: Number(value('hour')) };
}

function alertIdentity(alert: Pick<NormalizedWeatherAlert, 'identifier' | 'file'>): string {
  return `${alert.identifier}\0${alert.file}`;
}

function distanceKm(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number },
): number {
  const radians = (degrees: number): number => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(to.latitude - from.latitude);
  const longitudeDelta = radians(to.longitude - from.longitude);
  const fromLatitude = radians(from.latitude);
  const toLatitude = radians(to.latitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(fromLatitude) * Math.cos(toLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

function nearbyDistanceKm(area: WeatherAlertAreaRow, alert: OfficialAlertListItem): number | null {
  if (
    area.latitude === null ||
    area.longitude === null ||
    alert.latitude === null ||
    alert.latitude === undefined ||
    alert.longitude === null ||
    alert.longitude === undefined
  ) {
    return null;
  }
  const radius = parseWeatherProviderConfig(area).nearbyRadiusKm;
  if (radius === undefined || !NEARBY_SEVERE_WARNING.test(alert.headline)) return null;
  const measured = distanceKm(
    { latitude: area.latitude, longitude: area.longitude },
    { latitude: alert.latitude, longitude: alert.longitude },
  );
  return measured > 0 && measured <= radius ? Math.round(measured * 10) / 10 : null;
}

export function shouldNotifyTransition(transition: WeatherAlertTransition, provider: string): boolean {
  const coverage = transition.current?.coverage ?? transition.previous?.coverage ?? 'local';
  const changed =
    transition.kind !== 'updated' ||
    transition.current?.level !== transition.previous?.level ||
    transition.current?.type !== transition.previous?.type ||
    transition.current?.coverage !== transition.previous?.coverage;
  if (!changed) return false;
  if (coverage === 'local' || (transition.previous && (transition.previous.coverage ?? 'local') === 'local'))
    return true;
  const currentSeverity = transition.current ? warningSeverity({ provider, ...transition.current }) : null;
  const previousSeverity = transition.previous ? warningSeverity({ provider, ...transition.previous }) : null;
  return (
    currentSeverity?.notifyNearby === true ||
    previousSeverity?.notifyNearby === true ||
    transition.previous?.notificationSent === true
  );
}

function switchRepeats(
  area: WeatherAlertSubscriptionRow,
  feed: WeatherAlertFeed,
  firstBackupCheck: boolean,
  transitions: readonly WeatherAlertTransition[],
): Set<WeatherAlertTransition> {
  const switching = feed === 'backup' ? firstBackupCheck : hasAlertSet(area.subscription_id, 'backup');
  if (!switching) return new Set();
  const other = readConfirmedAlerts(area.subscription_id, feed === 'backup' ? 'primary' : 'backup')?.alerts ?? [];
  const active = other.filter((alert) => (alert.coverage ?? 'local') === 'local' && alert.type);
  return new Set(
    transitions.filter(
      (t) =>
        t.kind === 'issued' &&
        t.current &&
        active.some((alert) => alert.type === t.current!.type && alert.level === t.current!.level),
    ),
  );
}

function currentByAreaName(
  monitor: WeatherAlertMonitor,
  currentByArea: ReadonlyMap<number, NormalizedWeatherAlert[]>,
): Map<string, NormalizedWeatherAlert[]> {
  return new Map(
    monitor.areas.flatMap((area) => {
      const alerts = currentByArea.get(area.subscription_id);
      return alerts ? [[area.area_name, alerts] as const] : [];
    }),
  );
}

async function handleMonitorSuccess(
  monitor: WeatherAlertMonitor,
  currentByArea: ReadonlyMap<number, NormalizedWeatherAlert[]>,
  now: Date,
  deps: WeatherWorkerDeps,
  backupLocations: ReadonlySet<number> = new Set(),
): Promise<void> {
  const observedAt = now.toISOString();
  const feedOf = (area: WeatherAlertSubscriptionRow): WeatherAlertFeed =>
    backupLocations.has(area.location_id) ? 'backup' : 'primary';
  const observedAreas = monitor.areas.filter((area) => currentByArea.has(area.subscription_id));
  const priorByArea = new Map(
    observedAreas.map((area) => [area.subscription_id, readConfirmedAlerts(area.subscription_id, feedOf(area))]),
  );
  const changesByArea = new Map(
    observedAreas.map((area) => [
      area.subscription_id,
      diffWeatherAlerts(
        area.area_name,
        priorByArea.get(area.subscription_id)?.alerts ?? null,
        currentByArea.get(area.subscription_id) ?? [],
        observedAt,
      ),
    ]),
  );
  const transitions = observedAreas.flatMap((area) => changesByArea.get(area.subscription_id)!);
  const repeats = new Set(
    observedAreas.flatMap((area) => [
      ...switchRepeats(
        area,
        feedOf(area),
        priorByArea.get(area.subscription_id) === null,
        changesByArea.get(area.subscription_id)!,
      ),
    ]),
  );

  const visibleTransitions = transitions.filter((t) => {
    const area = monitor.areas.find((a) => a.area_name === t.areaName)!;
    if (repeats.has(t)) return false;
    if (t.kind === 'cleared' && (t.previous?.sourceProvider === 'qweather') !== (feedOf(area) === 'backup'))
      return false;
    return shouldNotifyTransition(t, area.provider);
  });
  let messageId: string | null = null;
  if (visibleTransitions.length > 0) {
    messageId = (
      await (deps.enqueueAlertSummary ?? enqueueWeatherAlertSummary)(
        monitor,
        visibleTransitions,
        currentByAreaName(monitor, currentByArea),
      )
    ).taskId;
  }
  for (const area of observedAreas) {
    const prior = new Map((priorByArea.get(area.subscription_id)?.alerts ?? []).map((a) => [alertIdentity(a), a]));
    const changes = changesByArea.get(area.subscription_id)!;
    const announced = visibleTransitions.filter((t) => t.areaName === area.area_name);
    const notified = new Set(announced.filter((t) => t.current).map((t) => alertIdentity(t.current!)));
    const current = (currentByArea.get(area.subscription_id) ?? []).map((alert) => ({
      ...alert,
      ...(alert.coverage === 'nearby'
        ? {
            notificationSent:
              notified.has(alertIdentity(alert)) ||
              prior.get(alertIdentity(alert))?.notificationSent === true ||
              changes.some(
                (t) => t.current && alertIdentity(t.current) === alertIdentity(alert) && t.previous?.notificationSent,
              ),
          }
        : {}),
    }));
    const feed = feedOf(area);
    commitAlertSet({
      subscriptionId: area.subscription_id,
      feed,
      defaultSource: area.provider,
      alerts: current,
      observedAt,
      replacedKeys: new Set(
        changes
          .filter(
            (t) =>
              t.kind === 'updated' &&
              t.previous &&
              t.current &&
              alertSourceKey(t.previous) !== alertSourceKey(t.current),
          )
          .map((t) => alertSourceKey(t.previous!)),
      ),
      notification:
        messageId && announced.length
          ? { messageId, changes: announced.map((t) => ({ change: t.kind, alert: (t.current ?? t.previous)! })) }
          : undefined,
    });
    if (feed === 'primary' && hasAlertSet(area.subscription_id, 'backup'))
      endAlertSet(area.subscription_id, 'backup', 'source-switched', observedAt);
  }

  const local = localDateHour(now);
  if (local.hour >= monitor.daily_hour_local && monitor.last_daily_date !== local.date && monitor.areas.length > 0) {
    await (deps.enqueueDailySummary ?? enqueueWeatherDailySummary)(
      { ...monitor, last_success_at: observedAt },
      local.date,
    );
    recordWeatherDailyEnqueued(monitor.agent_group_id, local.date, observedAt);
  } else if (
    monitor.last_daily_date === local.date &&
    local.hour < RAIN_REMINDER_LAST_HOUR &&
    monitor.areas.length > 0 &&
    Math.abs(now.getTime() - (lastRainRead.get(monitor.agent_group_id) ?? 0)) >= RAIN_READ_INTERVAL_MS
  ) {
    lastRainRead.set(monitor.agent_group_id, now.getTime());
    await (deps.enqueueRainReminders ?? enqueueWeatherRainReminders)(monitor, local.date, {
      now,
      fetchHttp: deps.fetchHttp,
    }).catch((error: unknown) => {
      log.warn('Weather rain reminders failed', {
        agentGroupId: monitor.agent_group_id,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

async function fetchCurrentAlerts(
  monitors: readonly WeatherAlertMonitor[],
  deps: WeatherWorkerDeps,
): Promise<{
  byLocation: Map<number, NormalizedWeatherAlert[]>;
  failedLocations: Set<number>;
  backupLocations: Set<number>;
}> {
  const distinct = new Map<number, WeatherAlertSubscriptionRow>();
  for (const area of monitors.flatMap((monitor) => monitor.areas)) distinct.set(area.location_id, area);
  const byLocation = new Map<number, NormalizedWeatherAlert[]>();
  const failedLocations = new Set<number>();
  const backupLocations = new Set<number>();

  const chinaAreas = [...distinct.values()].filter((area) => area.provider === 'china-weather');
  if (chinaAreas.length > 0) {
    try {
      const list = await (deps.fetchAlertList ?? fetchOfficialAlertList)({
        ...deps,
        onSourceResult:
          deps.onSourceResult ??
          ((source, operation, error) => recordWeatherSourceResult({ source }, operation, error)),
      });
      const neighborhoods = new Map<number, WeatherNeighborhood>();
      await Promise.all(
        chinaAreas.map(async (area) => {
          if (area.latitude === null || area.longitude === null) return;
          try {
            neighborhoods.set(area.location_id, await (deps.resolveNeighborhood ?? getWeatherNeighborhood)(area));
          } catch (error) {
            log.debug('Weather neighborhood unavailable; retaining active-source fallback', {
              areaName: area.area_name,
              error,
            });
          }
        }),
      );
      const relevant = new Map<string, (typeof list)[number]>();
      const previousByLocation = new Map(
        chinaAreas.map((area) => [
          area.location_id,
          new Map(
            monitors
              .flatMap((m) => m.areas.filter((a) => a.location_id === area.location_id))
              .flatMap((a) => readConfirmedAlerts(a.subscription_id, 'primary')?.alerts ?? [])
              .map((a) => [alertIdentity(a), a]),
          ),
        ]),
      );
      const previousAlerts = new Map(
        monitors
          .flatMap((m) => m.areas.flatMap((a) => readConfirmedAlerts(a.subscription_id, 'primary')?.alerts ?? []))
          .map((a) => [alertIdentity(a), a]),
      );
      for (const area of chinaAreas) {
        const neighborhood = neighborhoods.get(area.location_id);
        const priorById = previousByLocation.get(area.location_id)!;
        const previousIds = new Set(priorById.keys());
        for (const item of list) {
          if (
            area.area_name.startsWith(item.areaName) ||
            neighborhood?.places.some((p) => p.fullName.startsWith(item.areaName)) ||
            (!neighborhood && previousIds.has(alertIdentity(item)))
          ) {
            relevant.set(alertIdentity(item), item);
            continue;
          }
          const distance = nearbyDistanceKm(area, item);
          if (distance !== null) relevant.set(alertIdentity(item), item);
        }
      }
      const enriched = new Map(
        await Promise.all(
          [...relevant.entries()].map(async ([key, item]) => {
            const current = await (deps.enrichAlert ?? enrichOfficialAlert)(item, deps);
            const previous = previousAlerts.get(key);
            const alert =
              !current.detailAvailable && previous
                ? {
                    ...current,
                    type: current.type ?? previous.type,
                    level: current.level ?? previous.level,
                    issuedAt: current.issuedAt ?? previous.issuedAt,
                    expiresAt: current.expiresAt ?? previous.expiresAt,
                    content: previous.content,
                  }
                : current;
            return [key, alert] as const;
          }),
        ),
      );
      for (const area of chinaAreas) {
        const matched: NormalizedWeatherAlert[] = [];
        const neighborhood = neighborhoods.get(area.location_id);
        const priorById = previousByLocation.get(area.location_id)!;
        const previousIds = new Set(priorById.keys());
        for (const alert of enriched.values()) {
          if (warningCoversRegisteredArea(alert, area.area_name)) {
            matched.push({ ...alert, coverage: 'local', distanceKm: null });
            continue;
          }
          const distance = nearbyDistanceKm(area, alert);
          const inNeighborhood = neighborhood && matchedWeatherPlaces(alert, neighborhood).length > 0;
          if (!alert.detailAvailable && previousIds.has(alertIdentity(alert))) {
            const previous = priorById.get(alertIdentity(alert))!;
            matched.push({ ...alert, coverage: previous.coverage ?? 'local', distanceKm: previous.distanceKm ?? null });
          } else if (
            distance !== null ||
            (inNeighborhood && NEARBY_SEVERE_WARNING.test(alert.headline)) ||
            (!neighborhood && previousIds.has(alertIdentity(alert)))
          )
            matched.push({ ...alert, coverage: 'nearby', distanceKm: distance });
        }
        byLocation.set(area.location_id, matched);
      }
    } catch (err) {
      if (deps.signal?.aborted) return { byLocation, failedLocations, backupLocations };
      log.debug('China Weather warning-list fetch failed; preserving last confirmed state', { err });
      for (const area of chinaAreas) failedLocations.add(area.location_id);
      for (const area of chinaAreas) {
        try {
          const backup =
            deps.fetchBackupWarnings ?? (!deps.fetchAlertList && readQWeatherConfig() ? fetchQWeatherWarnings : null);
          if (!backup) continue;
          const warnings = await backup(area, { fetchHttp: deps.fetchHttp });
          byLocation.set(area.location_id, warnings);
          backupLocations.add(area.location_id);
          recordWeatherSourceResult(
            { source: 'qweather-backup', locationId: area.location_id },
            'fetch backup point warnings',
            null,
          );
        } catch (error) {
          recordWeatherSourceResult(
            { source: 'qweather-backup', locationId: area.location_id },
            'fetch backup point warnings',
            error,
          );
        }
      }
    }
  }

  const providerAreas = [...distinct.values()].filter((area) => area.provider !== 'china-weather');
  await Promise.all(
    providerAreas.map(async (area) => {
      try {
        const fetchAlerts =
          area.provider === 'nws' && deps.fetchNwsAlerts
            ? deps.fetchNwsAlerts
            : (deps.fetchProviderAlerts ?? fetchWeatherProviderAlerts);
        byLocation.set(area.location_id, await fetchAlerts(area, deps));
        recordWeatherSourceResult(
          { source: 'official', locationId: area.location_id },
          'fetch official warnings',
          null,
        );
      } catch (err) {
        recordWeatherSourceResult({ source: 'official', locationId: area.location_id }, 'fetch official warnings', err);
        failedLocations.add(area.location_id);
        log.debug('Weather provider alert fetch failed; preserving last confirmed state', {
          provider: area.provider,
          areaName: area.area_name,
          sourceLocationId: area.source_location_id,
          err,
        });
      }
    }),
  );

  return { byLocation, failedLocations, backupLocations };
}

async function handleMonitorFailure(monitor: WeatherAlertMonitor, now: Date, deps: WeatherWorkerDeps): Promise<void> {
  const at = now.toISOString();
  const state = recordWeatherFetchFailure(monitor.agent_group_id, at);
  if (!state || state.outageNotifiedAt) return;
  if (now.getTime() - Date.parse(state.failureStartedAt) < monitor.outage_after_minutes * 60_000) return;
  try {
    await (deps.deliverOutageNotice ?? deliverWeatherOutageNotice)(monitor, state.failureStartedAt);
    recordWeatherOutageNotified(monitor.agent_group_id, at);
    log.warn('Weather monitor prolonged-outage notice queued', { agentGroupId: monitor.agent_group_id });
  } catch (err) {
    log.warn('Weather monitor prolonged-outage notice could not be queued', {
      agentGroupId: monitor.agent_group_id,
      err,
    });
  }
}

export async function runWeatherAlertTick(deps: WeatherWorkerDeps = {}): Promise<void> {
  const monitors = listWeatherAlertMonitors().filter((monitor) => monitor.areas.length > 0);
  if (monitors.length === 0) return;
  const now = deps.now?.() ?? new Date();
  const observations = await fetchCurrentAlerts(monitors, deps);
  if (deps.signal?.aborted) return;
  for (const monitor of monitors) {
    const complete = monitor.areas.every((area) => !observations.failedLocations.has(area.location_id));
    if (complete) recordWeatherFetchSuccess(monitor.agent_group_id, now.toISOString());
    else await handleMonitorFailure(monitor, now, deps);

    const currentByArea = new Map<number, NormalizedWeatherAlert[]>();
    for (const area of monitor.areas) {
      const alerts = observations.byLocation.get(area.location_id);
      if (!alerts) continue;
      currentByArea.set(area.subscription_id, alerts);
    }
    try {
      await handleMonitorSuccess(monitor, currentByArea, now, deps, observations.backupLocations);
      recordWeatherJobResult(
        { job: 'process-monitor', agentGroupId: monitor.agent_group_id },
        'process weather monitor',
        null,
        now.toISOString(),
      );
    } catch (err) {
      recordWeatherJobResult(
        { job: 'process-monitor', agentGroupId: monitor.agent_group_id },
        'process weather monitor',
        err,
        now.toISOString(),
      );
      log.warn('Weather monitor processing failed; will retry next tick', {
        agentGroupId: monitor.agent_group_id,
        err,
      });
    }
  }
}

export function startWeatherAlertMonitor(): void {
  if (periodicTask && !periodicTask.isStopped()) {
    log.info('Weather alert monitor already running, skipping double-start');
    return;
  }
  periodicTask = createNonOverlappingPeriodicTask({
    intervalMs: WEATHER_POLL_INTERVAL_MS,
    runImmediately: true,
    unrefTimer: true,
    tick: () => {
      tickAbort = new AbortController();
      return runWeatherAlertTick({ signal: tickAbort.signal });
    },
  });
  periodicTask.start();
  log.info('Weather alert monitor started', { intervalMs: WEATHER_POLL_INTERVAL_MS });
}

export async function stopWeatherAlertMonitor(): Promise<void> {
  tickAbort?.abort();
  await (periodicTask?.stop() ?? alreadyStopped);
  await drainWeatherMapRenders();
}
