import type { Migration } from '../../../shared/db/migrations/index.js';
import { migration099CreateWeatherAlertMonitors } from './099-weather-alert-monitor.js';
import { migration100AddWeatherAreaLocationProviders } from './100-weather-alert-location-providers.js';
import { migration101AddWeatherAreaProviderConfig } from './101-weather-alert-provider-config.js';
import { migration102AllowWeatherAreasToShareSourceLocation } from './102-weather-alert-shared-source-locations.js';
import { migration103AddDailyHealthCheckAndRetuneWeatherPolling } from './103-weather-alert-risk-liveness.js';
import { migration108CreateWeatherSourceHealthAndBudgets } from './108-weather-source-health-budget.js';
import { migration115MoveWeatherAlertsToSubscriptionTables } from './115-weather-alert-records.js';
import { migration133CreateWeatherRainNotices } from './133-weather-rain-notices.js';
import { migration134CreateWeatherDigestDays } from './134-weather-digest-days.js';

export const centralMigrations: readonly Migration[] = Object.freeze([
  migration099CreateWeatherAlertMonitors,
  migration100AddWeatherAreaLocationProviders,
  migration101AddWeatherAreaProviderConfig,
  migration102AllowWeatherAreasToShareSourceLocation,
  migration103AddDailyHealthCheckAndRetuneWeatherPolling,
  migration108CreateWeatherSourceHealthAndBudgets,
  migration115MoveWeatherAlertsToSubscriptionTables,
  migration133CreateWeatherRainNotices,
  migration134CreateWeatherDigestDays,
]);
