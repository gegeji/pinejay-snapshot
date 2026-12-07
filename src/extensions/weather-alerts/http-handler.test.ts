import fs from 'node:fs';
import http from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = vi.hoisted(() => `/tmp/nanoclaw-weather-http-${process.pid}`);
vi.mock('../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/config.js')>()),
  DATA_DIR: TEST_DIR,
  GROUPS_DIR: `${TEST_DIR}/workspaces`,
}));

import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../shared/db/index.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { resolveSession, writeSessionMessage } from '../../core/session/session-manager.js';
import { bindWeatherHost } from './host.js';
import { weatherInstall } from './host-context.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { createWeatherAlertsHttpHandler } from './http-handler.js';
import { getWeatherAlertMonitor, writeWeatherAlertAreaState } from './store.js';

weatherInstall.set(hostInstall);

const GROUP = 'weather-agent';
const TOKEN = 'weather-bearer';
const renderMap = vi.fn(async () => ({
  filename: 'weather-123456789abc.png',
  bytes: Buffer.from('png-fixture'),
  cacheKey: 'fixture',
  cached: true,
  observedAt: new Date().toISOString(),
}));

let server: http.Server;
let baseUrl: string;
let sessionId: string;

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  runMigrations(initTestDb());
  const now = '2026-08-26T00:00:00.000Z';
  createAgentGroup({ id: GROUP, name: 'Weather', folder: GROUP, created_at: now });
  createMessagingGroup({
    id: 'weather-mg',
    channel_type: 'telegram',
    platform_id: 'telegram:-1001',
    name: 'Weather',
    is_group: 1,
    unknown_sender_policy: 'strict',
    created_at: now,
  });
  const resolved = resolveSession(GROUP, 'weather-mg', 'topic-1', 'per-thread');
  sessionId = resolved.session.id;
  writeSessionMessage(GROUP, sessionId, {
    id: 'chat-1',
    kind: 'chat',
    timestamp: now,
    platformId: 'telegram:-1001',
    channelType: 'telegram',
    threadId: 'topic-1',
    content: JSON.stringify({ sender: { user_id: 'telegram:123', display_name: 'Owner' }, text: '添加地区' }),
  });
  bindWeatherHost({
    ...createHostCapabilities(),
    recordEvent: (event) => {
      recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]);
    },
  });

  server = http.createServer(
    createWeatherAlertsHttpHandler({
      resolveBearerIdentity: (bearer) => (bearer === TOKEN ? { agentGroupId: GROUP, sessionId } : null),
      renderMap,
      validateArea: async () => undefined,
      validateLocation: async (input) => ({
        ...input,
        sourceLocationId: input.provider === 'open-meteo' ? '1.3521,103.8198' : '42.3503,-71.0424',
        timeZone: input.provider === 'open-meteo' ? 'Asia/Singapore' : 'America/New_York',
      }),
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('weather settings Host endpoint', () => {
  it.each([
    [
      new Error(
        'widget render failed: Weather labels could not be displayed completely: {"omittedWarnings":["黄埔区"]}',
      ),
      'weather-map-labels-incomplete',
    ],
    [Object.assign(new Error('Navigation timeout'), { name: 'TimeoutError' }), 'weather-map-timeout'],
    [new Error('net::ERR_CONNECTION_RESET'), 'weather-map-network-failed'],
    [new Error('No verified administrative locator for 黄埔区'), 'weather-map-render-failed'],
  ])('returns a specific map failure category for %s', async (error, code) => {
    const name = '广东省广州市南沙区';
    await api('/weather-alerts/areas/add', {
      method: 'POST',
      body: JSON.stringify({ areaName: name, stationCode: '101280112' }),
    });
    writeWeatherAlertAreaState(GROUP, name, [], new Date().toISOString());
    renderMap.mockRejectedValueOnce(error);
    const response = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ areaNames: [name] }),
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: code,
      failure: { code: 'weather_map_render_failed' },
    });
  });
  it.each(['zh-CN', 'en', 'zh-HK', 'ja'])(
    'passes explicit %s locale without changing the bearer identity',
    async (locale) => {
      const name = 'Fixture Town';
      await api('/weather-alerts/areas/add', {
        method: 'POST',
        body: JSON.stringify({ areaName: name, stationCode: '101280112' }),
      });
      const response = await api('/weather-alerts/render-map', {
        method: 'POST',
        body: JSON.stringify({ mode: 'daily', locale }),
      });
      expect(response.status).toBe(200);
      expect(renderMap).toHaveBeenLastCalledWith(
        expect.objectContaining({ locale, area: expect.objectContaining({ agent_group_id: GROUP }) }),
      );
      const invalid = await api('/weather-alerts/render-map', {
        method: 'POST',
        body: JSON.stringify({ mode: 'daily', locale: 'fr' }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ failure: { code: 'weather_map_locale_invalid' } });
    },
  );
  it('allows daily forecasts without a current warning state but keeps current mode protected', async () => {
    const name = '广东省广州市南沙区';
    await api('/weather-alerts/areas/add', {
      method: 'POST',
      body: JSON.stringify({ areaName: name, stationCode: '101280112' }),
    });
    const periods = {
      forecastDate: '2026-11-20',
      timeZone: 'Asia/Shanghai',
      periods: [
        { key: 'day' as const, start: '2026-11-20 07:00', end: '2026-11-20 19:00' },
        { key: 'night' as const, start: '2026-11-20 19:00', end: '2026-11-21 07:00' },
      ],
    };
    renderMap.mockResolvedValueOnce({ ...(await renderMap()), daily: periods } as never);
    renderMap.mockClear();
    const daily = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ areaNames: [name], mode: 'daily' }),
    });
    expect(daily.status).toBe(200);
    const dailyImages = ((await daily.json()) as { images: Array<{ areaName?: string; daily?: unknown }> }).images;
    expect(dailyImages[0]).toMatchObject({ areaName: name, daily: periods });
    expect(renderMap).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'daily',
        alerts: [],
        forecastDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      }),
    );
    const current = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ areaNames: [name], mode: 'current' }),
    });
    expect(current.status).toBe(409);
    const invalid = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ mode: 'hourly' }),
    });
    expect(invalid.status).toBe(400);
  });
  it('renders only registered current observations from the bearer group', async () => {
    const name = '广东省广州市南沙区';
    await api('/weather-alerts/areas/add', {
      method: 'POST',
      body: JSON.stringify({ areaName: name, stationCode: '101280112' }),
    });
    writeWeatherAlertAreaState(GROUP, name, [], new Date().toISOString());
    const response = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ areaNames: [name] }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { images: Array<{ pngBase64: string; cached: boolean }> };
    expect(body.images[0]).toMatchObject({ pngBase64: Buffer.from('png-fixture').toString('base64'), cached: true });
    expect(renderMap).toHaveBeenCalledWith(
      expect.objectContaining({ area: expect.objectContaining({ agent_group_id: GROUP }), alerts: [] }),
    );
    const refused = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ areaNames: ['other-group-place'] }),
    });
    expect(refused.status).toBe(400);
  });
  it('does not present an old observation as a current map', async () => {
    const name = '广东省广州市南沙区';
    await api('/weather-alerts/areas/add', {
      method: 'POST',
      body: JSON.stringify({ areaName: name, stationCode: '101280112' }),
    });
    writeWeatherAlertAreaState(GROUP, name, [], new Date(Date.now() - 31 * 60_000).toISOString());
    const response = await api('/weather-alerts/render-map', {
      method: 'POST',
      body: JSON.stringify({ areaNames: [name] }),
    });
    expect(response.status).toBe(409);
  });
  it('binds settings, delivery target and outage recipient to the bearer identity', async () => {
    const added = await api('/weather-alerts/areas/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        areaName: '广东省广州市南沙区',
        stationCode: '101280112',
        latitude: 22.8,
        longitude: 113.54,
        nearbyRadiusKm: 35,
      }),
    });
    expect(added.status).toBe(200);
    const body = (await added.json()) as {
      settings: { areas: Array<{ areaName: string; stationCode: string }> };
    };
    expect(body).not.toHaveProperty('importedLegacyState');
    expect(body).not.toHaveProperty('retiredLegacyTaskSeries');
    expect(body.settings.areas).toEqual([
      {
        areaName: '广东省广州市南沙区',
        provider: 'china-weather',
        alertCapability: 'official',
        sourceLocationId: '101280112',
        stationCode: '101280112',
        latitude: 22.8,
        longitude: 113.54,
        timeZone: 'Asia/Shanghai',
        providerConfig: { nearbyRadiusKm: 35 },
      },
    ]);
    expect(getWeatherAlertMonitor(GROUP)).toMatchObject({ session_id: sessionId, notify_user_id: 'telegram:123' });
    expect(getWeatherAlertMonitor(GROUP)).not.toHaveProperty('platform_id');

    const listed = await api('/weather-alerts/settings');
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      ok: true,
      settings: {
        sessionId,
        deliverySessionActive: true,
        pollMinutes: 15,
        prolongedOutageMinutes: 20,
        lastSuccessAt: null,
        failureStartedAt: null,
        outageNotifiedAt: null,
      },
    });

    const removed = await api('/weather-alerts/areas/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ areaName: '广东省广州市南沙区' }),
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ settings: { areas: [] } });
  });

  it('rejects a request whose bearer has no container identity', async () => {
    const response = await fetch(`${baseUrl}/weather-alerts/settings`, {
      headers: { authorization: 'Bearer wrong' },
    });
    expect(response.status).toBe(401);
  });

  it('rejects nearby coverage without a complete coordinate pair', async () => {
    const response = await api('/weather-alerts/areas/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        areaName: '广东省广州市南沙区',
        stationCode: '101280112',
        latitude: 22.8,
        nearbyRadiusKm: 35,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      ok: false,
      error: 'latitude and longitude must be provided together',
    });
  });

  it('registers a validated NWS point with official time-zone metadata', async () => {
    const response = await api('/weather-alerts/areas/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        areaName: '美国马萨诸塞州波士顿 Waterfront/Seaport',
        provider: 'nws',
        latitude: 42.3503,
        longitude: -71.0424,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      settings: {
        areas: [
          {
            areaName: '美国马萨诸塞州波士顿 Waterfront/Seaport',
            provider: 'nws',
            alertCapability: 'official',
            sourceLocationId: '42.3503,-71.0424',
            latitude: 42.3503,
            longitude: -71.0424,
            timeZone: 'America/New_York',
            providerConfig: {},
          },
        ],
      },
    });
  });

  it('exposes forecast-only capability for a global coordinate registration', async () => {
    const response = await api('/weather-alerts/areas/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        areaName: '新加坡',
        provider: 'open-meteo',
        latitude: 1.3521,
        longitude: 103.8198,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      settings: {
        areas: [
          {
            areaName: '新加坡',
            provider: 'open-meteo',
            alertCapability: 'forecast-only',
            timeZone: 'Asia/Singapore',
            providerConfig: {},
          },
        ],
      },
    });
  });
});
