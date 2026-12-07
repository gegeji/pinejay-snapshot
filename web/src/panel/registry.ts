import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

import type {
  PANEL_COMPONENT_SLOTS,
  PanelComponentKey,
  PanelSlotProps,
} from '../../../src/shared/contracts/shared/panel';

export type PanelComponentProps<Key extends PanelComponentKey> = PanelSlotProps[(typeof PANEL_COMPONENT_SLOTS)[Key]];

export type PanelComponentRegistry = {
  readonly [Key in PanelComponentKey]: LazyExoticComponent<ComponentType<PanelComponentProps<Key>>>;
};

export const PANEL_COMPONENT_REGISTRY: PanelComponentRegistry = {
  'chronicle.nav-entry': lazy(() =>
    import('../components/chronicle/ChronicleNavEntry').then((module) => ({ default: module.ChronicleNavEntry })),
  ),
  'chronicle.page': lazy(() => import('../pages/chronicle/ChronicleModulePage')),
  'weather-alerts.nav-entry': lazy(() =>
    import('../components/weather/WeatherNavEntry').then((module) => ({ default: module.WeatherNavEntry })),
  ),
  'weather-alerts.page': lazy(() => import('../pages/weather-alerts/WeatherAlertsPage')),
  'wiki.nav-entry': lazy(() =>
    import('../components/wiki/WikiNavEntry').then((module) => ({ default: module.WikiNavEntry })),
  ),
  'wiki.page': lazy(() => import('../pages/wiki/WikiPage')),
};
