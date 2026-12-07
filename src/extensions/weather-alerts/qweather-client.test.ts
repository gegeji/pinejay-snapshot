import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, verify } from 'node:crypto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { initTestDb, closeDb, getDb } from '../../shared/db/connection.js';
import { runMigrations } from '../../shared/db/migrations/index.js';
import { requestQWeather, qweatherToken, type QWeatherConfig } from './qweather-client.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { createHostCapabilities } from '../../shared/extension-host/host-capabilities.js';
import { bindWeatherHost } from './host.js';

function bindTestWeatherHost(): void {
  bindWeatherHost({
    ...createHostCapabilities(),
    recordEvent: (event) => {
      recordRuntimeEvent(event as Parameters<typeof recordRuntimeEvent>[0]);
    },
  });
}

let directory: string;
let config: QWeatherConfig;
const now = new Date('2026-09-19T02:00:00Z');
beforeEach(() => {
  runMigrations(initTestDb());
  bindTestWeatherHost();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qweather-auth-'));
  const { privateKey } = generateKeyPairSync('ed25519');
  const privateKeyPath = path.join(directory, 'private.pem');
  fs.writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  config = {
    host: 'test.qweatherapi.com',
    keyId: 'key',
    developerId: 'developer',
    projectId: 'project',
    privateKeyPath,
    budget: { account: 'account', month: '2026-09', initialUsage: 0 },
  };
});
afterEach(() => {
  closeDb();
  fs.rmSync(directory, { recursive: true, force: true });
});
it('signs a verifiable short-lived JWT with all official identity fields', () => {
  const token = qweatherToken(config, now.getTime()),
    [header, payload, signature] = token.split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'EdDSA', kid: 'key' });
  const body = JSON.parse(Buffer.from(payload, 'base64url').toString());
  expect(body).toMatchObject({ iss: 'developer', sub: 'project' });
  expect(body.exp - body.iat).toBe(900);
  expect(
    verify(
      null,
      Buffer.from(`${header}.${payload}`),
      fs.readFileSync(config.privateKeyPath),
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
});
it('blocks HTTP before exceeding budget and counts timeouts conservatively', async () => {
  const fetchHttp = vi.fn(async () => {
    throw new Error('timeout');
  });
  config.budget.initialUsage = 44999;
  await expect(
    requestQWeather(config, '/weather/v1/daily/22.90/112.89?days=3&lang=zh', fetchHttp, now),
  ).rejects.toThrow('timeout');
  await expect(
    requestQWeather(config, '/weather/v1/daily/22.90/112.89?days=3&lang=zh', fetchHttp, now),
  ).rejects.toThrow('exhausted');
  expect(fetchHttp).toHaveBeenCalledTimes(1);
  expect(getDb().prepare('SELECT used FROM weather_request_budgets').get()).toEqual({ used: 45000 });
});

it('rejects all paid API categories and path traversal before signing or reserving requests', async () => {
  const fetchHttp = vi.fn();
  for (const endpoint of [
    '/tropical/v1/storm',
    '/ocean/v1/marine',
    '/solar/v1/radiation',
    '/weather/v1/../../ocean/v1/marine',
    '/weather/v1/daily/22.90/112.89',
    '/weather/v1/daily/22.90/112.89?days=30&lang=zh',
    '/weather/v1/hourly/22.90/112.89?hours=240&lang=zh',
    '/weather/v1/hourly/22.90/112.89?hours=96&lang=zh&unit=i',
    '/weather/v1/minutely/22.90/112.89',
    '/airquality/v1/current/22.90/112.89',
  ])
    await expect(requestQWeather(config, endpoint, fetchHttp, now)).rejects.toThrow('destination');
  expect(fetchHttp).not.toHaveBeenCalled();
  expect(getDb().prepare('SELECT count(*) n FROM weather_request_budgets').get()).toEqual({ n: 0 });
});

it('allows only the day/night forecast, the hourly forecast and current warnings', async () => {
  const fetchHttp = vi.fn(async () => new Response('{}', { status: 200 }));
  for (const endpoint of [
    '/weather/v1/daily/22.90/112.89?days=3&lang=zh',
    '/weather/v1/hourly/22.90/112.89?hours=96&lang=zh',
    '/weatheralert/v1/current/22.90/112.89?lang=zh',
  ])
    await expect(requestQWeather(config, endpoint, fetchHttp, now)).resolves.toEqual({});
  expect(fetchHttp).toHaveBeenCalledTimes(3);
  for (const call of fetchHttp.mock.calls as unknown as Array<[string, RequestInit]>) {
    expect(call[0]).toMatch(/^https:\/\/[a-z0-9.-]+\.qweatherapi\.com\//);
    expect(call[1].redirect).toBe('error');
  }
});

it('reads today and tomorrow from one daily request, and the hourly backup from its own endpoint', async () => {
  const { fetchQWeatherHourly, fetchQWeatherPeriods } = await import('./qweather-source.js');
  const cacheRoot = fs.mkdtempSync(path.join(directory, 'cache-'));
  const day = (date: string, next: string) => ({
    daytime: {
      forecastStartTime: `${date}T07:00:00+08:00`,
      forecastEndTime: `${date}T19:00:00+08:00`,
      condition: { text: '晴', code: '100' },
      temperatureMin: { value: 20, unit: '°C' },
      temperatureMax: { value: 28, unit: '°C' },
    },
    nighttime: {
      forecastStartTime: `${date}T19:00:00+08:00`,
      forecastEndTime: `${next}T07:00:00+08:00`,
      condition: { text: '多云', code: '151' },
      temperatureMin: { value: 19, unit: '°C' },
      temperatureMax: { value: 24, unit: '°C' },
    },
  });
  const urls: string[] = [];
  const fetchHttp = vi.fn(async (url: string) => {
    urls.push(url);
    return url.includes('/hourly/')
      ? Response.json({
          hours: [
            {
              forecastTime: '2026-09-19T03:00Z',
              precipitation: { amount: { value: 1, unit: 'mm' }, probability: 0.5 },
            },
          ],
        })
      : Response.json({
          days: [day('2026-09-19', '2026-09-20'), day('2026-09-20', '2026-09-21'), day('2026-09-21', '2026-09-22')],
        });
  }) as unknown as typeof fetch;
  const place = { id: 'p', latitude: 22.9, longitude: 112.89 } as never;
  const options = { config, fetchHttp, cacheRoot, now: now.getTime() };
  const today = await fetchQWeatherPeriods([place], '2026-09-19', 'Asia/Shanghai', options);
  const tomorrow = await fetchQWeatherPeriods([place], '2026-09-20', 'Asia/Shanghai', options);
  expect(today.get('p')![0].startAt).toBe('2026-09-19T07:00:00+08:00');
  expect(tomorrow.get('p')![0].startAt).toBe('2026-09-20T07:00:00+08:00');
  await fetchQWeatherHourly(place, { config, fetchHttp, now: now.getTime() });
  expect(urls.map((url) => new URL(url).pathname + new URL(url).search)).toEqual([
    '/weather/v1/daily/22.90/112.89?days=3&lang=zh',
    '/weather/v1/hourly/22.90/112.89?hours=96&lang=zh',
  ]);
  expect(getDb().prepare('SELECT used FROM weather_request_budgets').get()).toEqual({ used: 2 });
});
