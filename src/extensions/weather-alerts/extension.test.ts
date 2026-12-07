import { describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/storage/roots.js', async () => {
  const actual = await vi.importActual<typeof import('../../shared/storage/roots.js')>('../../shared/storage/roots.js');
  return { ...actual, storageRoots: () => ({ ...actual.storageRoots(), cacheRoot: '/tmp/weather-extension-cache' }) };
});

import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { EXTENSION_MIGRATIONS } from '../../shared/extension-host/extension-migrations.generated.js';
import { composeHostExtensions } from '../../core/extension-runtime/compose.js';
import { weatherHostExtension } from './extension.js';
import { weatherHost } from './host.js';
import { weatherMapRuntime } from './map-runtime.js';
import { readQWeatherConfig } from './qweather-client.js';
import { wechatMirrorEnabled } from './wechat-copy.js';

function capabilities(): HostExtensionCapabilities {
  return {
    render: { rasterize: vi.fn() },
    messages: {},
    sessions: { query: {} },
  } as unknown as HostExtensionCapabilities;
}

const SETTINGS: Record<string, string> = {
  AMAP_API_KEY: 'amap-key',
  MAPBOX_PUBLIC_TOKEN: 'pk.public',
  QWEATHER_API_HOST: 'abc.qweatherapi.com',
  QWEATHER_KEY_ID: 'kid',
  QWEATHER_DEVELOPER_ID: 'dev',
  QWEATHER_PROJECT_ID: 'project',
  QWEATHER_PRIVATE_KEY_PATH: '/tmp/key.pem',
  QWEATHER_BUDGET_ACCOUNT: 'account',
  QWEATHER_BUDGET_MONTH: '2026-09',
  QWEATHER_INITIAL_USAGE: '10',
  WEATHER_WECHAT_MIRROR: 'true',
};

describe('weather Host extension', () => {
  it('declares its settings, worker, bridge route and migrations without starting anything', async () => {
    const caps = capabilities();
    const events: unknown[] = [];
    const runtime = composeHostExtensions([weatherHostExtension], {
      recordEvent: (event) => {
        events.push(event);
        return 'event';
      },
      capabilities: caps,
      settings: { get: (key) => SETTINGS[key], processEnv: () => ({}) },
    });

    expect(runtime.services.map(({ service }) => [service.name, service.phase, service.failure])).toEqual([
      ['weather settings', 'prepare', 'fail-start'],
      ['weather alert monitor', 'background', 'fail-start'],
    ]);
    expect(runtime.sweepJobs.map(({ extensionId, job }) => [extensionId, job.name])).toEqual([
      ['weather-alerts', 'weather-prewarm'],
    ]);
    const [settings, monitor] = runtime.services.map(({ service }) => service);
    expect(monitor.enabled?.({ rehearsal: true })).toBe(false);
    expect(monitor.enabled?.({ rehearsal: false })).toBe(true);

    await settings.start({ rehearsal: false });
    expect(weatherMapRuntime()).toEqual({
      amapKey: 'amap-key',
      mapboxPublicToken: 'pk.public',
      cacheRoot: '/tmp/weather-extension-cache',
    });
    expect(readQWeatherConfig()).toMatchObject({ host: 'abc.qweatherapi.com', budget: { initialUsage: 10 } });
    expect(wechatMirrorEnabled()).toBe(true);

    expect(runtime.containerServices.map(({ service }) => service)).toEqual([
      expect.objectContaining({
        name: 'weather-alerts',
        pathPrefix: '/weather-alerts',
        urlEnv: 'NANOCLAW_HOST_WEATHER_URL',
        bearerEnv: 'NANOCLAW_HOST_SERVICE_BEARER',
      }),
    ]);
    expect(runtime.containerServices[0].service.agentGroupIds).toBeUndefined();

    expect(weatherHost().render).toBe(caps.render);
    weatherHost().recordEvent({ severity: 'warn', summary: 's', detail: { kind: 'weather.source-degraded' } });
    expect(events).toEqual([
      expect.objectContaining({ detail: { kind: 'weather.source-degraded', componentId: 'weather-alerts' } }),
    ]);

    expect(runtime.panelContributions.map(({ slot, component, route }) => [slot, component, route?.path])).toEqual([
      ['nav.entry', 'weather-alerts.nav-entry', '/m/weather-alerts'],
      ['page', 'weather-alerts.page', '/m/weather-alerts'],
    ]);
    expect(runtime.panelContributions[1].route?.boardRoute).toBe('weather-alerts');

    const migrations = EXTENSION_MIGRATIONS.find((entry) => entry.directory === 'weather-alerts');
    expect(migrations?.migrations.map((migration) => migration.name)).toContain('host-weather-alert-monitor');
  });

  it('ignores a secret Mapbox token', async () => {
    const runtime = composeHostExtensions([weatherHostExtension], {
      recordEvent: () => 'event',
      capabilities: capabilities(),
      settings: { get: (key) => ({ MAPBOX_PUBLIC_TOKEN: 'sk.secret' })[key], processEnv: () => ({}) },
    });
    await runtime.services[0].service.start({ rehearsal: false });
    expect(weatherMapRuntime().mapboxPublicToken).toBeUndefined();
    expect(readQWeatherConfig()).toBeNull();
    expect(wechatMirrorEnabled()).toBe(false);
  });
});
