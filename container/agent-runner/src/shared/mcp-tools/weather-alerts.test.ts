import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import { sendFile } from './core.js';
import * as core from './core.js';
import { renderWeatherMapTool } from './weather-alerts.js';
import { resultText } from './test-helpers.js';

const originalFetch = globalThis.fetch;
const originalBearer = process.env.NANOCLAW_HOST_SERVICE_BEARER;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalBearer === undefined) delete process.env.NANOCLAW_HOST_SERVICE_BEARER;
  else process.env.NANOCLAW_HOST_SERVICE_BEARER = originalBearer;
  mock.restore();
});
describe('fixed weather map tool', () => {
  test('sends rendered images through the existing send_file reply path and removes temporary files', async () => {
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'test-weather-bearer';
    let requested = null as Record<string, unknown> | null;
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      requested = JSON.parse(String(init?.body));
      return Response.json({
        ok: true,
        images: [
          {
            filename: 'weather-123456789abc.png',
            pngBase64: Buffer.from('image-data').toString('base64'),
            cacheKey: 'snapshot',
          },
        ],
      });
    }) as unknown as typeof fetch;
    let savedPath = '';
    const send = spyOn(sendFile, 'handler').mockImplementation(async (args) => {
      savedPath = String(typeof args === 'object' && args !== null && 'path' in args ? args.path : '');
      expect(fs.readFileSync(savedPath, 'utf8')).toBe('image-data');
      return { content: [{ type: 'text', text: 'sent' }] };
    });
    const result = await renderWeatherMapTool.handler({ area_names: ['广东省佛山市高明区'], to: 'current' });
    expect(result.isError).toBeUndefined();
    expect(requested).toEqual({ areaNames: ['广东省佛山市高明区'] });
    expect(send).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(savedPath)).toBe(false);
  });
  test('does not send files when the Host rejects stale weather data', async () => {
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'test-weather-bearer';
    globalThis.fetch = mock(async () =>
      Response.json({ ok: false, error: 'observation stale' }, { status: 409 }),
    ) as unknown as typeof fetch;
    const send = spyOn(sendFile, 'handler');
    const result = await renderWeatherMapTool.handler({});
    expect(result.isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  test('sends several requested maps in one outbox batch', async () => {
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'test-weather-bearer';
    globalThis.fetch = mock(async () =>
      Response.json({
        ok: true,
        images: [
          {
            filename: 'weather-123456789abc.png',
            pngBase64: Buffer.from('first').toString('base64'),
            cacheKey: 'first',
          },
          {
            filename: 'weather-abcdef123456.png',
            pngBase64: Buffer.from('second').toString('base64'),
            cacheKey: 'second',
          },
        ],
      }),
    ) as unknown as typeof fetch;
    const paths: string[] = [];
    const batch = spyOn(core, 'sendFileBatch').mockImplementation(async (args) => {
      paths.push(...args.files.map((f) => f.path));
      expect(args.files.map((f) => fs.readFileSync(f.path, 'utf8'))).toEqual(['first', 'second']);
      expect(args.to).toBe('current');
      return { content: [{ type: 'text', text: 'sent' }] };
    });
    const single = spyOn(sendFile, 'handler');
    expect((await renderWeatherMapTool.handler({ to: 'current' })).isError).toBeUndefined();
    expect(batch).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(paths.every((p) => !fs.existsSync(p))).toBe(true);
  });
});

test.each(['zh-CN', 'en', 'zh-HK', 'ja'])(
  'passes explicit %s locale to the Host without inferring recipient preferences',
  async (locale) => {
    process.env.NANOCLAW_HOST_SERVICE_BEARER = 'test-weather-bearer';
    let requested: unknown;
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      requested = JSON.parse(String(init?.body));
      return Response.json({
        ok: true,
        images: [
          {
            filename: 'weather-123456789abc.png',
            pngBase64: Buffer.from('fixture').toString('base64'),
            cacheKey: 'fixture',
          },
        ],
      });
    }) as unknown as typeof fetch;
    spyOn(sendFile, 'handler').mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] });
    expect(
      (await renderWeatherMapTool.handler({ area_names: ['Fixture Town'], mode: 'daily', locale })).isError,
    ).toBeUndefined();
    expect(requested).toEqual({ areaNames: ['Fixture Town'], mode: 'daily', locale });
    expect(JSON.stringify(renderWeatherMapTool.tool.inputSchema)).toContain('zh-HK');
  },
);

test('tells the agent the day and night periods the Host drew, not fixed hours', async () => {
  process.env.NANOCLAW_HOST_SERVICE_BEARER = 'test-weather-bearer';
  const daily = {
    forecastDate: '2026-11-20',
    timeZone: 'Asia/Shanghai',
    periods: [
      { key: 'day', start: '2026-11-20 07:00', end: '2026-11-20 19:00' },
      { key: 'night', start: '2026-11-20 19:00', end: '2026-11-21 07:00' },
    ],
  };
  globalThis.fetch = mock(async () =>
    Response.json({
      ok: true,
      images: [
        {
          areaName: '广东省佛山市高明区',
          filename: 'weather-123456789abc.png',
          pngBase64: Buffer.from('fixture').toString('base64'),
          cacheKey: 'fixture',
          daily,
        },
      ],
    }),
  ) as unknown as typeof fetch;
  spyOn(sendFile, 'handler').mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] });
  const result = await renderWeatherMapTool.handler({ area_names: ['广东省佛山市高明区'], mode: 'daily' });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(resultText(result)).dailyPeriods).toEqual([{ areaName: '广东省佛山市高明区', ...daily }]);
  expect(renderWeatherMapTool.tool.description).not.toMatch(/\d{2}:\d{2}/);
});

test('names the location of every day and night period when all locations are drawn', async () => {
  process.env.NANOCLAW_HOST_SERVICE_BEARER = 'test-weather-bearer';
  const dailyFor = (date: string) => ({
    forecastDate: date,
    timeZone: 'Asia/Shanghai',
    periods: [{ key: 'day', start: `${date} 07:00`, end: `${date} 19:00` }],
  });
  globalThis.fetch = mock(async () =>
    Response.json({
      ok: true,
      images: [
        {
          areaName: 'First Town',
          filename: 'weather-111111111111.png',
          pngBase64: Buffer.from('a').toString('base64'),
          cacheKey: 'a',
          daily: dailyFor('2026-11-20'),
        },
        {
          areaName: 'Second Town',
          filename: 'weather-222222222222.png',
          pngBase64: Buffer.from('b').toString('base64'),
          cacheKey: 'b',
          daily: dailyFor('2026-11-21'),
        },
      ],
    }),
  ) as unknown as typeof fetch;
  spyOn(core, 'sendFileBatch').mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] });
  const result = await renderWeatherMapTool.handler({ mode: 'daily' });
  const periods = JSON.parse(resultText(result)).dailyPeriods as Array<{ areaName: string; forecastDate: string }>;
  expect(periods.map((entry) => [entry.areaName, entry.forecastDate])).toEqual([
    ['First Town', '2026-11-20'],
    ['Second Town', '2026-11-21'],
  ]);
});
