import { createHash } from 'node:crypto';

import { fingerprintAlerts } from './store.js';
import type { NormalizedWeatherAlert, WeatherAlertTransition } from './types.js';

function alertKey(alert: NormalizedWeatherAlert): string {
  return alert.identifier || alert.file;
}

function alertFingerprint(alert: NormalizedWeatherAlert): string {
  return fingerprintAlerts([alert]);
}

export function diffWeatherAlerts(
  areaName: string,
  previous: readonly NormalizedWeatherAlert[] | null,
  current: readonly NormalizedWeatherAlert[],
  detectedAt: string,
): WeatherAlertTransition[] {
  const before = new Map((previous ?? []).map((alert) => [alertKey(alert), alert]));
  const after = new Map(current.map((alert) => [alertKey(alert), alert]));
  const transitions: WeatherAlertTransition[] = [];
  const replaced = new Set<string>();
  const continuing = (a: NormalizedWeatherAlert, b: NormalizedWeatherAlert): boolean =>
    Boolean(a.type && a.type === b.type && a.areaName === b.areaName);

  for (const [key, alert] of after) {
    let prior = before.get(key);
    if (!prior) {
      const candidates = [...before.values()].filter((a) => !after.has(alertKey(a)) && continuing(a, alert));
      const replacements = [...after.values()].filter((a) => !before.has(alertKey(a)) && continuing(a, alert));
      if (candidates.length === 1 && replacements.length === 1) {
        prior = candidates[0];
        replaced.add(alertKey(prior));
      }
    }
    if (!prior) {
      transitions.push({ areaName, kind: 'issued', current: alert, previous: null, detectedAt });
    } else if (alertFingerprint(prior) !== alertFingerprint(alert)) {
      transitions.push({
        areaName,
        kind: 'updated',
        current: { ...alert, notificationSent: prior.notificationSent },
        previous: prior,
        detectedAt,
      });
    }
  }
  for (const [key, alert] of before) {
    if (!after.has(key) && !replaced.has(key))
      transitions.push({ areaName, kind: 'cleared', current: null, previous: alert, detectedAt });
  }
  return transitions;
}

export function transitionTaskId(agentGroupId: string, transitions: readonly WeatherAlertTransition[]): string {
  const withoutTimes = (alert: NormalizedWeatherAlert | null) => {
    if (!alert?.sourceTimes) return alert;
    const { sourceTimes: _sourceTimes, ...rest } = alert;
    return rest;
  };
  const stableTransitions = transitions.map(({ detectedAt: _detectedAt, ...transition }) => ({
    ...transition,
    current: withoutTimes(transition.current),
    previous: withoutTimes(transition.previous),
  }));
  const digest = createHash('sha256')
    .update(JSON.stringify({ agentGroupId, transitions: stableTransitions }))
    .digest('hex')
    .slice(0, 24);
  return `weather-alert-${digest}`;
}
