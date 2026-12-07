import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { resolveMapboxPublicToken } from '../geo/mapbox-token.js';
import { createWeatherBoardRoute } from './board-route.js';
import { WEATHER_EVENT_KINDS } from './event-kinds.js';
import { bindWeatherHost } from './host.js';
import { weatherInstall } from './host-context.js';
import { createWeatherAlertsHttpHandler, WEATHER_ALERTS_PATH_PREFIX } from './http-handler.js';
import { configureWeatherMapRuntime } from './map-runtime.js';
import { createWeatherPrewarm } from './prewarm.js';
import { configureQWeatherRuntime, QWEATHER_ENV_KEYS } from './qweather-client.js';
import { configureWechatMirror, WECHAT_MIRROR_SETTING } from './wechat-copy.js';
import { startWeatherAlertMonitor, stopWeatherAlertMonitor } from './worker.js';

export const weatherHostExtension = defineHostExtension({
  id: 'weather-alerts',
  capabilities: ['messages', 'sessions', 'render', 'board', 'models'],
  setup(api) {
    weatherInstall.set(api.install);
    api.registerEventKinds(WEATHER_EVENT_KINDS);
    bindWeatherHost({
      messages: api.messages,
      sessions: api.sessions,
      render: api.render,
      models: api.models,
      recordEvent: (event) => {
        api.events.record({}, event);
      },
    });

    api.registerService({
      name: 'weather settings',
      phase: 'prepare',
      failure: 'fail-start',
      start() {
        const setting = (key: string) => api.settings.get(key);
        configureWeatherMapRuntime({
          amapKey: setting('AMAP_API_KEY'),
          mapboxPublicToken: resolveMapboxPublicToken(setting),
          cacheRoot: api.install.storageRoots().cacheRoot,
        });
        configureQWeatherRuntime(Object.fromEntries(QWEATHER_ENV_KEYS.map((key) => [key, setting(key)])));
        configureWechatMirror(setting(WECHAT_MIRROR_SETTING));
      },
    });

    api.registerService({
      name: 'weather alert monitor',
      phase: 'background',
      failure: 'fail-start',
      enabled: ({ rehearsal }) => !rehearsal,
      start: () => startWeatherAlertMonitor(),
      stop: () => stopWeatherAlertMonitor(),
    });

    api.registerSweepJob({
      name: 'weather-prewarm',
      failureLabel: 'Weather refresh failed',
      run: createWeatherPrewarm(),
    });

    api.registerBoardRoute(createWeatherBoardRoute());
    api.contributePanel({
      id: 'weather-alerts.nav',
      slot: 'nav.entry',
      component: 'weather-alerts.nav-entry',
      titleKey: 'weatherPanel.title',
      order: 200,
      route: { path: '/m/weather-alerts' },
    });
    api.contributePanel({
      id: 'weather-alerts.page',
      slot: 'page',
      component: 'weather-alerts.page',
      titleKey: 'weatherPanel.title',
      order: 200,
      route: { path: '/m/weather-alerts', boardRoute: 'weather-alerts' },
    });

    api.registerContainerService({
      name: 'weather-alerts',
      pathPrefix: WEATHER_ALERTS_PATH_PREFIX,
      urlEnv: 'NANOCLAW_HOST_WEATHER_URL',
      bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      createHandler: ({ resolveBearerIdentity }) => createWeatherAlertsHttpHandler({ resolveBearerIdentity }),
    });
  },
});
