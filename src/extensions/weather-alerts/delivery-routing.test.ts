import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WeatherAlertMonitor, NormalizedWeatherAlert, WeatherAlertTransition } from './types.js';
import { enqueueWeatherAlertSummary, enqueueWeatherDailySummary } from './delivery.js';
import { bindWeatherHost, type WeatherHost } from './host.js';
import { DIGEST_READ_RETRY } from './digest-data.js';
import { configureWechatMirror } from './wechat-copy.js';

const state = vi.hoisted(() => ({
  render: vi.fn(),
  digest: vi.fn(),
  periods: vi.fn(),
  rain: vi.fn(),
  air: vi.fn(),
  signals: vi.fn(),
  model: vi.fn(),
  health: vi.fn(),
  notices: [] as unknown[],
  chatTurnReads: 0,
  days: [] as Array<Record<string, unknown>>,
  fresh: null as unknown,
  pending: [] as Array<{ message: { id: string } }>,
  mirror: vi.fn(),
  events: [] as Array<{ detail: Record<string, unknown> }>,
  sent: [] as Array<{ id: string; content: string; platformId?: string; threadId?: string | null }>,
  route: { status: 'active', route: { platformId: 'local', channelType: 'cli', threadId: null as string | null } } as {
    status: string;
    route: { platformId: string; channelType: string; threadId: string | null } | null;
  },
}));
vi.mock('./wechat-copy.js', async (original) => ({
  ...(await original<typeof import('./wechat-copy.js')>()),
  mirrorWeatherToWechat: state.mirror,
}));
vi.mock('./map-renderer.js', () => ({ renderWeatherMap: state.render, renderWeatherDigestImage: state.digest }));
vi.mock('./map-forecast.js', () => ({
  fetchMapPeriodForecast: state.periods,
  weatherForecastDate: () => '2026-09-14',
}));
vi.mock('./map-outlook.js', () => ({ fetchAir: state.air, OUTLOOK_SLOW_TTL_MS: 3_600_000 }));
vi.mock('./place-forecast.js', () => ({
  readPlaceHourly: async (place: unknown, options: unknown) => {
    const rain = (await state.rain(place, options)) as { hours: string[]; mm: number[]; probability: number[] };
    const signals = (await state.signals()) as {
      uvIndexMax: number;
      gustMaxKmh: number;
      morningVisibilityMinM: number;
    };
    const all = <T>(value: T) => rain.hours.map(() => value);
    return {
      hours: rain.hours,
      temperatureC: all(null),
      code: all(null),
      isDay: all(true),
      precipitationMm: rain.mm,
      precipitationProbability: rain.probability,
      uvIndex: all(signals.uvIndexMax),
      gustKmh: all(signals.gustMaxKmh),
      visibilityM: all(signals.morningVisibilityMinM),
      source: 'open-meteo',
      readAt: new Date().toISOString(),
    };
  },
}));
vi.mock('./push-places.js', () => ({
  areaTimeZone: () => 'Asia/Shanghai',
  focusPlace: async (area: { area_name: string }) => ({ id: area.area_name, latitude: 22, longitude: 113 }),
}));
vi.mock('./health.js', () => ({ recordWeatherJobResult: vi.fn(), recordDigestReadResult: state.health }));
vi.mock('./store.js', () => ({
  readFreshWeatherAlertAreaState: (_group: string, areaName: string) =>
    (state.fresh as (areaName: string) => unknown)(areaName),
  recordRainNotice: (notice: unknown) => state.notices.push(notice),
  readDigestDays: (_group: string, areaName: string, from: string, to: string) =>
    state.days.filter((d) => d.areaName === areaName && String(d.localDate) >= from && String(d.localDate) <= to),
  recordDigestDay: (day: Record<string, unknown>) => state.days.push(day),
}));
const periods = [
  {
    key: 'day',
    startAt: '2026-09-14T00:00:00Z',
    endAt: '2026-09-14T10:00:00Z',
    lowC: 26,
    highC: 31,
    conditionCode: '100',
    conditionText: '晴',
    label: '白天',
    hours: 10,
  },
  {
    key: 'night',
    startAt: '2026-09-14T10:00:00Z',
    endAt: '2026-09-15T00:00:00Z',
    lowC: 22,
    highC: 25,
    conditionCode: '150',
    conditionText: '晴',
    label: '夜间',
    hours: 14,
  },
];
function rainForecast(rain: Record<number, [number, number]>) {
  const start = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const hours = Array.from({ length: 77 }, (_, i) => new Date(start + i * 3_600_000).toISOString());
  const pick = (at: 0 | 1) =>
    hours.map((iso) => {
      const ms = Date.parse(iso);
      const sameDay =
        new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10) ===
        new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
      return sameDay ? (rain[new Date(ms + 8 * 3_600_000).getUTCHours()]?.[at] ?? 0) : 0;
    });
  return { hours, mm: pick(0), probability: pick(1) };
}
const monitor = {
  agent_group_id: 'test',
  session_id: 'session',
  last_success_at: '2026-09-14T00:05:00Z',
  areas: [{ area_name: '坪山区', provider: 'china-weather', subscription_id: 1, location_id: 1 }],
} as unknown as WeatherAlertMonitor;
afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-14T00:10:00Z'));
  bindWeatherHost({
    messages: {
      queued: (_group: string, _session: string, id: string) => state.pending.some((entry) => entry.message.id === id),
      send: (_group: string, _session: string, message: { id: string; content: string }) => {
        state.sent.push(message);
        state.pending.push({ message });
      },
    },
    sessions: {
      query: {
        replyRoute: () => state.route,
        chatTurns: () => {
          state.chatTurnReads += 1;
          return [{ role: 'user', timestamp: new Date().toISOString(), text: 'fixture-plan cycling home at dusk' }];
        },
      },
    },
    models: { structuredTurn: state.model },
    recordEvent: (event: { detail: Record<string, unknown> }) => state.events.push(event),
  } as unknown as WeatherHost);
  state.mirror.mockReset();
  state.events.length = 0;
  configureWechatMirror(undefined);
  state.days.length = 0;
  DIGEST_READ_RETRY.delaysMs = [0, 0];
  state.health.mockReset();
  state.signals.mockReset();
  state.signals.mockResolvedValue({ uvIndexMax: 3, gustMaxKmh: 10, morningVisibilityMinM: 20000 });
  state.model.mockReset();
  state.model.mockRejectedValue(new Error('no model in this test'));
  state.route = { status: 'active', route: { platformId: 'local', channelType: 'cli', threadId: null } };
  state.pending.length = 0;
  state.sent.length = 0;
  state.fresh = () => ({ state: { alerts: [], observedAt: new Date().toISOString() }, backup: false });
  state.render.mockReset();
  state.render.mockResolvedValue({ filename: 'weather-fixture.png', bytes: Buffer.from('fixture') });
  state.digest.mockReset();
  state.digest.mockImplementation(async (_html: string, locale: string) => ({
    filename: `weather-digest-${state.digest.mock.calls.length}.png`,
    bytes: Buffer.from('fixture'),
    locale,
  }));
  state.periods.mockReset();
  state.periods.mockImplementation(
    async (places: Array<{ id: string }>) => new Map(places.map((p) => [p.id, periods])),
  );
  state.rain.mockReset();
  state.rain.mockResolvedValue(rainForecast({}));
  state.air.mockReset();
  state.air.mockResolvedValue({
    current: { usAqi: 40, time: new Date().toISOString() },
    periods: { today: 40, tomorrow: 40 },
  });
  state.notices.length = 0;
  state.chatTurnReads = 0;
});

it('uses one digest image for morning delivery and current images for warning changes', async () => {
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(state.render).not.toHaveBeenCalled();
  expect(state.digest).toHaveBeenCalledTimes(1);
  expect(state.digest.mock.calls[0][0]).toContain('坪山区');
  expect(JSON.parse(state.sent[0].content).text).toBe('');
  const alert = {
    areaName: '坪山区',
    identifier: 'rain',
    file: 'rain',
    type: '暴雨',
    level: '橙色',
    sourceUrl: 'https://example.test/rain',
  };
  await enqueueWeatherAlertSummary(monitor, [
    {
      areaName: '坪山区',
      kind: 'issued',
      detectedAt: monitor.last_success_at!,
      previous: null,
      current: alert as never,
    },
  ]);
  expect(state.render.mock.calls[0][0].mode).toBe('current');
  expect(JSON.parse(state.sent[1].content).text).toContain('新增');
});

function change(
  areaName: string,
  coverage: 'local' | 'nearby',
  kind: 'issued' | 'cleared' = 'issued',
): WeatherAlertTransition {
  const alert = {
    areaName: coverage === 'local' ? areaName : '番禺区',
    identifier: 'rain',
    file: 'rain',
    type: '暴雨',
    level: '黄色',
    sourceUrl: 'https://example.test/rain',
    coverage,
  } as NormalizedWeatherAlert;
  return {
    areaName,
    kind,
    detectedAt: monitor.last_success_at!,
    current: kind === 'issued' ? alert : null,
    previous: kind === 'cleared' ? alert : null,
  };
}

it('sends nearby changes as one deduplicated text without rendering any map', async () => {
  const two = { ...monitor, areas: [...monitor.areas, { ...monitor.areas[0], area_name: '南沙区' }] };
  await enqueueWeatherAlertSummary(two, [change('坪山区', 'nearby'), change('南沙区', 'nearby')]);
  expect(state.render).not.toHaveBeenCalled();
  expect(state.sent).toHaveLength(1);
  const message = JSON.parse(state.sent[0].content);
  expect(message.text.match(/暴雨黄色预警/g)).toHaveLength(1);
  expect(message.text).toContain('周边');
  expect(message.files).toBeUndefined();
});

it('groups local issue and clearance maps under one change caption', async () => {
  const two = { ...monitor, areas: [...monitor.areas, { ...monitor.areas[0], area_name: '南沙区' }] };
  state.render.mockImplementation(async ({ area }) => ({
    filename: `weather-${area.area_name}.png`,
    bytes: Buffer.from('fixture'),
  }));
  await enqueueWeatherAlertSummary(
    two,
    [change('坪山区', 'local'), change('南沙区', 'local', 'cleared')],
    new Map([['南沙区', []]]),
  );
  expect(state.sent).toHaveLength(1);
  expect(state.render).toHaveBeenCalledTimes(2);
  expect(state.render.mock.calls[1][0].alerts).toEqual([]);
  const message = JSON.parse(state.sent[0].content);
  expect(message.files).toHaveLength(2);
  expect(message.text).toContain('新增');
  expect(message.text).toContain('已解除');
});

it('retains change text when a local map fails', async () => {
  state.render.mockRejectedValue(new Error('map unavailable'));
  await enqueueWeatherAlertSummary(monitor, [change('坪山区', 'local', 'cleared')]);
  expect(JSON.parse(state.sent[0].content).text).toContain('已解除');
});

it('publishes one complete digest once after a forecast retry', async () => {
  const two = { ...monitor, areas: [...monitor.areas, { ...monitor.areas[0], area_name: '高明区' }] };
  state.periods.mockRejectedValueOnce(new Error('missing night forecast'));
  await expect(enqueueWeatherDailySummary(two, '2026-09-14')).rejects.toThrow('incomplete');
  expect(state.sent).toHaveLength(0);
  await enqueueWeatherDailySummary(two, '2026-09-14');
  expect(state.sent).toHaveLength(1);
  expect(JSON.parse(state.sent[0].content).files).toHaveLength(1);
  await enqueueWeatherDailySummary(two, '2026-09-14');
  expect(state.sent).toHaveLength(1);
});

it('starts a second image at the fourth place', async () => {
  const four = {
    ...monitor,
    areas: ['甲', '乙', '丙', '丁'].map((area_name) => ({ ...monitor.areas[0], area_name })),
  };
  await enqueueWeatherDailySummary(four, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).files).toHaveLength(2);
});

it('retries each read, then names what is still missing in the caption and not on the image', async () => {
  state.rain.mockRejectedValue(new Error('rain down'));
  state.air.mockRejectedValue(new Error('air down'));
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(state.rain).toHaveBeenCalledTimes(3);
  expect(state.air).toHaveBeenCalledTimes(3);
  expect(state.sent).toHaveLength(1);
  expect(JSON.parse(state.sent[0].content).text).toBe('坪山区：降雨、空气质量、紫外线、阵风和能见度数据未取到');
  expect(state.digest.mock.calls[0][0]).not.toContain('AQI');
  expect(state.digest.mock.calls[0][0]).not.toContain('未取到');
  expect(state.notices).toHaveLength(0);
  expect(state.health).toHaveBeenCalledWith('坪山区', 'rain', 'rain down', expect.any(String));
  expect(state.health).toHaveBeenCalledWith('坪山区', 'air', 'air down', expect.any(String));
  expect(state.health).toHaveBeenCalledWith('坪山区', 'signals', 'rain down', expect.any(String));
});

it('a read that succeeds on retry is not reported missing', async () => {
  state.rain.mockRejectedValueOnce(new Error('timeout'));
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(state.rain).toHaveBeenCalledTimes(2);
  expect(JSON.parse(state.sent[0].content).text).toBe('');
  expect(state.health).toHaveBeenCalledWith('坪山区', 'rain', null, expect.any(String));
});

it('sends to where the delivery session points now, and refuses a session without a channel', async () => {
  const transition = (identifier: string) =>
    [
      {
        areaName: '坪山区',
        kind: 'issued',
        current: {
          areaName: '广东省深圳市',
          identifier,
          file: identifier,
          type: '暴雨',
          level: '橙色',
          sourceUrl: 'https://example.test/rain',
          coverage: 'nearby',
        },
        previous: null,
        detectedAt: '2026-09-14T00:00:00Z',
      },
    ] as unknown as WeatherAlertTransition[];
  state.route = {
    status: 'active',
    route: { platformId: 'telegram:-1', channelType: 'telegram', threadId: 'topic-1' },
  };
  await enqueueWeatherAlertSummary(monitor, transition('a'));
  state.route = {
    status: 'active',
    route: { platformId: 'telegram:-2', channelType: 'telegram', threadId: 'topic-9' },
  };
  await enqueueWeatherAlertSummary(monitor, transition('b'));
  expect(state.sent.map((message) => [message.platformId, message.threadId])).toEqual([
    ['telegram:-1', 'topic-1'],
    ['telegram:-2', 'topic-9'],
  ]);
  state.route = { status: 'active', route: null };
  await expect(enqueueWeatherAlertSummary(monitor, transition('c'))).rejects.toThrow(/no channel/);
  await expect(enqueueWeatherAlertSummary({ ...monitor, session_id: null }, transition('d'))).rejects.toThrow(
    /no delivery session/,
  );
});

it('passes optional receiver locale to daily and alert images', async () => {
  await enqueueWeatherDailySummary(monitor, '2026-09-14', { locale: 'ja' });
  expect(state.digest.mock.calls.at(-1)?.[1]).toBe('ja');
  await enqueueWeatherAlertSummary(monitor, [change('坪山区', 'local')], new Map(), { locale: 'en' });
  expect(state.render).toHaveBeenLastCalledWith(expect.objectContaining({ locale: 'en' }));
});

it('lists only local warnings in force in the morning caption, whichever feed supplied them', async () => {
  const three = {
    ...monitor,
    areas: [
      { area_name: '深圳市坪山区', provider: 'china-weather', subscription_id: 1, location_id: 1 },
      { area_name: '广州市南沙区东涌镇', provider: 'china-weather', subscription_id: 2, location_id: 2 },
      { area_name: '佛山市高明区', provider: 'china-weather', subscription_id: 3, location_id: 3 },
    ],
  } as unknown as WeatherAlertMonitor;
  const rain = { type: '暴雨', level: '黄色', headline: '暴雨黄色预警', sourceUrl: 'https://example.test/rain' };
  const nearby = { ...rain, coverage: 'nearby', sourceUrl: 'https://example.test/nearby' };
  state.fresh = (areaName: string) =>
    areaName.endsWith('坪山区')
      ? { state: { alerts: [rain, nearby], observedAt: new Date().toISOString() }, backup: true }
      : areaName.endsWith('东涌镇')
        ? null
        : { state: { alerts: [], observedAt: new Date().toISOString() }, backup: false };
  await enqueueWeatherDailySummary(three, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).text).toBe(
    '坪山区：[暴雨黄色预警](https://example.test/rain)  \n东涌镇：预警信息未知',
  );
});

it('without the editor, sends every candidate in its own words and remembers the rain it announced', async () => {
  const rain = { type: '暴雨', level: '黄色', headline: '暴雨黄色预警', sourceUrl: 'https://example.test/rain' };
  state.fresh = () => ({ state: { alerts: [rain], observedAt: new Date().toISOString() }, backup: false });
  const local = new Date(Date.now() + 8 * 3_600_000).getUTCHours();
  if (local >= 22) return;
  state.rain.mockResolvedValue(rainForecast({ [local + 2]: [3, 80] }));
  state.air.mockResolvedValue({
    current: { usAqi: 90, time: new Date().toISOString() },
    periods: { today: 128, tomorrow: 40 },
  });
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).text).toBe(
    `坪山区：[暴雨黄色预警](https://example.test/rain)  \n坪山区：${local + 1} 时至 ${local + 2} 时可能下雨，记得带伞  \n坪山区：今天空气对敏感人群不健康`,
  );
  expect(state.notices).toEqual([expect.objectContaining({ kind: 'digest', areaName: '坪山区', peakMm: 3 })]);
  expect(state.days).toEqual([
    expect.objectContaining({
      areaName: '坪山区',
      localDate: '2026-09-14',
      highC: 31,
      lowC: 22,
      writtenBy: 'thresholds',
      lines: [
        { kind: 'warning', day: 'today', text: '暴雨黄色预警' },
        { kind: 'rain', day: 'today', text: `${local + 1} 时至 ${local + 2} 时可能下雨，记得带伞` },
        { kind: 'air', day: 'today', text: '今天空气对敏感人群不健康' },
      ],
    }),
  ]);
});

it('says nothing about a place with no candidate, not even that it stays dry', async () => {
  state.air.mockResolvedValue({
    current: { usAqi: 90, time: new Date().toISOString() },
    periods: { today: 100, tomorrow: 40 },
  });
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).text).toBe('');
  expect(state.digest.mock.calls[0][0]).not.toContain('没有雨');
  expect(state.model).not.toHaveBeenCalled();
});

it("compares the high with the one stored by yesterday's digest", async () => {
  state.days.push({ areaName: '坪山区', localDate: '2026-09-13', highC: 39, lowC: 28, lines: [] });
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).text).toBe('坪山区：比昨天冷 8°，早上出门加件外套');
  expect(state.digest.mock.calls[0][0]).toContain('今天最高 31°，昨天最高 39°');
});

it("sends the editor's sentence when every number in it comes from its candidate", async () => {
  state.signals.mockResolvedValue({ uvIndexMax: 9, gustMaxKmh: 45, morningVisibilityMinM: 20000 });
  state.model.mockResolvedValue({
    places: [
      {
        place: '坪山区',
        lines: [
          { kind: 'uv', day: 'today', sentence: '紫外线指数 9，中午遛狗记得防晒' },
          { kind: 'wind', day: 'today', sentence: '阵风 9 级，小心' },
        ],
      },
    ],
  });
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(state.model).toHaveBeenCalledWith(
    'test',
    expect.objectContaining({ model: 'claude-haiku-5-5', label: 'weather digest editor' }),
  );
  expect(JSON.parse(state.sent[0].content).text).toBe(
    '坪山区：紫外线指数 9，中午遛狗记得防晒  \n坪山区：阵风 6 级，骑车和户外小心',
  );
  expect(state.days[0]).toEqual(expect.objectContaining({ writtenBy: 'editor' }));
});

it('words the digest without reading anything the person wrote in the weather topic', async () => {
  state.signals.mockResolvedValue({ uvIndexMax: 9, gustMaxKmh: 10, morningVisibilityMinM: 20000 });
  state.model.mockResolvedValue({ places: [{ place: '坪山区', lines: [] }] });
  await enqueueWeatherDailySummary({ ...monitor, session_id: 'sess-fixture' }, '2026-09-14');
  expect(state.model).toHaveBeenCalled();
  expect(state.chatTurnReads).toBe(0);
  const prompt = String((state.model.mock.calls[0][1] as { prompt: string }).prompt);
  expect(prompt).not.toContain('fixture-plan');
  expect(prompt).not.toMatch(/own messages/i);
});

it('sends the rain the editor did not write in its own words, and counts it as announced', async () => {
  const local = new Date(Date.now() + 8 * 3_600_000).getUTCHours();
  if (local >= 22) return;
  state.rain.mockResolvedValue(rainForecast({ [local + 2]: [3, 80] }));
  state.days.push({ areaName: '坪山区', localDate: '2026-09-13', highC: 39, lowC: 28, lines: [] });
  state.model.mockResolvedValue({
    places: [{ place: '坪山区', lines: [{ kind: 'cooling', day: 'today', sentence: '比昨天冷 8°，加件外套' }] }],
  });
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).text).toBe(
    `坪山区：${local + 1} 时至 ${local + 2} 时可能下雨，记得带伞  \n坪山区：比昨天冷 8°，加件外套`,
  );
  expect(state.notices).toHaveLength(1);
});

it('cannot drop a candidate: an empty answer still sends the air line', async () => {
  state.air.mockResolvedValue({
    current: { usAqi: 90, time: new Date().toISOString() },
    periods: { today: 157, tomorrow: 40 },
  });
  state.model.mockResolvedValue({ places: [{ place: '坪山区', lines: [] }] });
  await enqueueWeatherDailySummary(monitor, '2026-09-14');
  expect(JSON.parse(state.sent[0].content).text).toBe('坪山区：今天空气不健康');
  expect(state.digest.mock.calls[0][0]).toContain('AQI 157');
  expect(state.days[0]).toEqual(expect.objectContaining({ writtenBy: 'editor' }));
});

describe('forecast line of an official warning', () => {
  const issued = (type: string) =>
    ({
      areaName: '坪山区',
      kind: 'issued',
      detectedAt: '2026-09-14T00:00:00Z',
      current: {
        type,
        level: '黄色',
        headline: `${type}黄色预警`,
        sourceUrl: 'https://example.test/w',
        coverage: 'local',
        areaName: '坪山区',
        identifier: type,
        file: type,
      },
    }) as unknown as WeatherAlertTransition;
  const textOf = () => JSON.parse(state.sent[0].content).text as string;

  it('adds the rain to a rain warning', async () => {
    const local = new Date(Date.now() + 8 * 3_600_000).getUTCHours();
    if (local >= 22) return;
    state.rain.mockResolvedValue(rainForecast({ [local + 2]: [3, 90] }));
    await enqueueWeatherAlertSummary(monitor, [issued('暴雨')]);
    expect(textOf()).toContain(`预报今天 ${local + 1} 时至 ${local + 2} 时可能下雨，今天还有约 3 mm，概率最高 90%。`);
  });
  it('leaves the rain out when the model expects none, and the warning still goes', async () => {
    await enqueueWeatherAlertSummary(monitor, [issued('暴雨')]);
    expect(textOf()).toContain('新增[暴雨黄色预警]');
    expect(textOf()).not.toContain('预报');
  });
  it('leaves the line out when the forecast cannot be read', async () => {
    state.rain.mockRejectedValue(new Error('down'));
    await enqueueWeatherAlertSummary(monitor, [issued('暴雨')]);
    expect(textOf()).toContain('新增[暴雨黄色预警]');
    expect(textOf()).not.toContain('预报');
  });
  it('adds the air now to a pollution warning', async () => {
    state.air.mockResolvedValue({ current: { usAqi: 168, time: new Date().toISOString() }, periods: { today: 170 } });
    await enqueueWeatherAlertSummary(monitor, [issued('霾')]);
    expect(textOf()).toContain('现在空气不健康，AQI 168。');
  });
  it('does not call good air or an old reading the present', async () => {
    await enqueueWeatherAlertSummary(monitor, [issued('霾')]);
    expect(textOf()).not.toContain('AQI');
    state.sent.length = 0;
    state.pending.length = 0;
    state.air.mockResolvedValue({ current: { usAqi: 168, time: '2026-01-01T00:00:00Z' }, periods: { today: 170 } });
    await enqueueWeatherAlertSummary(monitor, [issued('沙尘')]);
    expect(textOf()).not.toContain('AQI');
  });
  it('adds nothing to other warnings, clearances or lowered levels', async () => {
    await enqueueWeatherAlertSummary(monitor, [issued('高温')]);
    expect(state.rain).not.toHaveBeenCalled();
    expect(state.air).not.toHaveBeenCalled();
    const current = issued('暴雨').current!;
    const lowered = {
      ...issued('暴雨'),
      kind: 'updated',
      previous: { ...current, level: '橙色' },
    } as WeatherAlertTransition;
    const cleared = {
      ...issued('暴雨'),
      kind: 'cleared',
      current: null,
      previous: current,
    } as unknown as WeatherAlertTransition;
    await enqueueWeatherAlertSummary(monitor, [lowered]);
    await enqueueWeatherAlertSummary(monitor, [cleared]);
    expect(state.rain).not.toHaveBeenCalled();
  });
});

describe('the WeChat copy', () => {
  const warningAlert = (extra: Record<string, unknown>) =>
    ({
      areaName: '坪山区',
      identifier: 'w',
      file: 'w',
      coverage: 'local',
      sourceUrl: 'https://example.test/warning?a=(1)',
      type: null,
      level: null,
      ...extra,
    }) as NormalizedWeatherAlert;

  it('copies the digest with its images and a caption that has no Markdown', async () => {
    state.fresh = () => ({
      state: {
        alerts: [
          warningAlert({ headline: '[试验]预警', identifier: 'a' }),
          warningAlert({ type: '暴雨', level: '橙色', headline: 'x', identifier: 'b' }),
        ],
        observedAt: new Date().toISOString(),
      },
      backup: false,
    });
    const { taskId } = await enqueueWeatherDailySummary(monitor, '2026-09-14');
    const telegram = JSON.parse(state.sent[0].content);
    expect(telegram.text).toContain('[暴雨橙色预警](https://example.test/warning?a=%281%29)');
    expect(telegram.text).toContain('[\\[试验\\]预警](https://example.test/warning?a=%281%29)');
    expect(state.mirror).toHaveBeenCalledTimes(1);
    const [, copy] = state.mirror.mock.calls[0];
    expect(copy).toMatchObject({ scope: 'digest', sourceId: taskId });
    expect(copy.files).toHaveLength(1);
    expect(copy.plainText()).toBe(
      '坪山区：[试验]预警 https://example.test/warning?a=(1)\n坪山区：暴雨橙色预警 https://example.test/warning?a=(1)',
    );
  });

  it('copies a warning change as one plain line per fact, the forecast sentence on its own line', async () => {
    state.rain.mockResolvedValue(rainForecast({ 14: [3, 80] }));
    const { taskId } = await enqueueWeatherAlertSummary(monitor, [change('坪山区', 'local')]);
    const [, copy] = state.mirror.mock.calls[0];
    expect(copy).toMatchObject({ scope: 'alert', sourceId: taskId });
    expect(copy.files).toHaveLength(1);
    const lines = (copy.plainText() as string).split('\n');
    expect(lines[0]).toBe('坪山区：新增暴雨黄色预警 https://example.test/rain');
    expect(lines[1]).toContain('预报今天');
    expect(copy.plainText()).not.toMatch(/\*\*|\]\(|\\| {2}\n/);
  });

  it('puts the cleared word before the address and breaks lines without Markdown hard breaks', async () => {
    const two = { ...monitor, areas: [...monitor.areas, { ...monitor.areas[0], area_name: '南沙区' }] };
    await enqueueWeatherAlertSummary(two, [change('坪山区', 'local'), change('南沙区', 'local', 'cleared')]);
    const [, copy] = state.mirror.mock.calls[0];
    expect(copy.plainText()).toContain('\n南沙区：暴雨黄色预警已解除 https://example.test/rain');
    expect(JSON.parse(state.sent[0].content).text).toContain('  \n');
  });

  it('does not copy a message that was already queued', async () => {
    await enqueueWeatherDailySummary(monitor, '2026-09-14');
    await enqueueWeatherDailySummary(monitor, '2026-09-14');
    expect(state.mirror).toHaveBeenCalledTimes(1);
  });

  it('leaves the Telegram message, the digest record and the rain notice alone when the copy fails', async () => {
    const actual = await vi.importActual<typeof import('./wechat-copy.js')>('./wechat-copy.js');
    state.mirror.mockImplementation(actual.mirrorWeatherToWechat);
    configureWechatMirror('true');
    state.rain.mockResolvedValue(rainForecast({ 14: [3, 80] }));
    await expect(enqueueWeatherDailySummary(monitor, '2026-09-14')).resolves.toMatchObject({ inserted: true });
    expect(state.sent).toHaveLength(1);
    expect(state.days).toHaveLength(1);
    expect(state.notices).toHaveLength(1);
    expect(state.events.map((event) => event.detail)).toEqual([
      expect.objectContaining({ kind: 'weather.wechat-mirror-failed', reason: 'send-failed' }),
    ]);
  });
});
