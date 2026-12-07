import { beforeEach, expect, it, vi } from 'vitest';
import { bindWeatherHost, type WeatherHost } from './host.js';
import { enqueueWeatherRainReminders } from './rain-reminders.js';
import type { WeatherAlertMonitor } from './types.js';

const state = vi.hoisted(() => ({
  notices: [] as Array<Record<string, unknown>>,
  reads: [] as Array<[number, string, number]>,
  sent: [] as Array<{ id: string; content: string }>,
  alerts: new Map<string, unknown[]>(),
  mirror: vi.fn(),
}));
vi.mock('./wechat-copy.js', () => ({ mirrorWeatherToWechat: state.mirror }));
vi.mock('./store.js', () => ({
  readFreshWeatherAlertAreaState: (_group: string, area: string) => ({
    state: { alerts: state.alerts.get(area) ?? [] },
  }),
  readRainNotices: () => state.notices,
  recordRainNotice: (n: Record<string, unknown>) =>
    state.notices.push({
      id: state.notices.length + 1,
      area_name: n.areaName,
      kind: n.kind,
      message_id: n.messageId,
      start_at: new Date(n.startAt as number).toISOString(),
      end_at: new Date(n.endAt as number).toISOString(),
      peak_mm: n.peakMm,
    }),
  recordRainNoticeRead: (id: number, at: string, mm: number) => state.reads.push([id, at, mm]),
}));
vi.mock('./map-cache.js', async (original) => ({
  ...(await original<typeof import('./map-cache.js')>()),
  cachedWeatherData: (_key: string, _ttl: number, read: () => Promise<unknown>) => read(),
}));
vi.mock('./map-renderer.js', () => ({ renderWeatherMap: vi.fn(), renderWeatherDigestImage: vi.fn() }));
vi.mock('./health.js', () => ({ recordWeatherJobResult: vi.fn() }));

const HOUR = 3_600_000;
const NOW = new Date('2026-09-14T03:10:00Z'); // 11:10 local
const BASE = Date.parse('2026-09-14T03:00:00Z');

function rainy(rain: Record<number, [number, number]>): typeof fetch {
  const time = Array.from({ length: 120 }, (_, i) => new Date(BASE - 3 * HOUR + i * HOUR).toISOString().slice(0, 16));
  const at = (i: number) => rain[8 + i];
  return (async () =>
    new Response(
      JSON.stringify({
        hourly: {
          time,
          precipitation: time.map((_, i) => at(i)?.[0] ?? 0),
          precipitation_probability: time.map((_, i) => at(i)?.[1] ?? 0),
        },
      }),
    )) as unknown as typeof fetch;
}

let cacheStamp = 0;
function area(name: string) {
  cacheStamp += 1;
  return {
    area_name: name,
    provider: 'china-weather',
    subscription_id: cacheStamp,
    location_id: cacheStamp,
    latitude: 20 + cacheStamp / 1000,
    longitude: 110,
    time_zone: 'Asia/Shanghai',
  };
}
const monitorOf = (...names: string[]) =>
  ({ agent_group_id: 'g', session_id: 's', areas: names.map(area) }) as unknown as WeatherAlertMonitor;

async function run(monitor: WeatherAlertMonitor, fetchHttp: typeof fetch) {
  return enqueueWeatherRainReminders(monitor, '2026-09-14', { now: NOW, fetchHttp });
}
const text = (i = 0) => JSON.parse(state.sent[i].content).text as string;

beforeEach(() => {
  state.notices.length = 0;
  state.reads.length = 0;
  state.sent.length = 0;
  state.alerts.clear();
  state.mirror.mockReset();
  bindWeatherHost({
    messages: {
      queued: (_g: string, _s: string, id: string) => state.sent.some((m) => m.id === id),
      send: (_g: string, _s: string, m: { id: string; content: string }) => state.sent.push(m),
    },
    sessions: {
      query: {
        replyRoute: () => ({ status: 'active', route: { platformId: 'p', channelType: 'telegram', threadId: null } }),
      },
    },
  } as unknown as WeatherHost);
});

it('sends one ordinary message with the conclusion first', async () => {
  await run(monitorOf('广东省佛山市高明区'), rainy({ 14: [2, 80], 15: [2, 60], 16: [2, 70], 17: [0.4, 40] }));
  expect(state.sent).toHaveLength(1);
  expect(text()).toBe('**高明区：预报 13 时至 17 时可能下雨**  \n这段时间约 6 mm，概率最高 80%。');
  expect(JSON.parse(state.sent[0].content).files).toBeUndefined();
});

it('stays on Telegram: a reminder is never copied to WeChat', async () => {
  await run(monitorOf('高明区'), rainy({ 14: [3, 80] }));
  expect(state.sent).toHaveLength(1);
  expect(state.mirror).not.toHaveBeenCalled();
});

it('merges places of one read into one message', async () => {
  await run(monitorOf('高明区', '东涌镇'), rainy({ 14: [3, 80] }));
  expect(state.sent).toHaveLength(1);
  expect(text()).toContain('**2 个地点预报可能下雨**');
  expect(text()).toContain('高明区 13 时至 14 时，约 3 mm，概率最高 80%。');
  expect(text()).toContain('东涌镇 13 时至 14 时，约 3 mm，概率最高 80%。');
});

it('does not repeat itself on the next read or after a restart', async () => {
  const monitor = monitorOf('高明区');
  const fetchHttp = rainy({ 14: [3, 80] });
  await run(monitor, fetchHttp);
  await run(monitor, fetchHttp);
  expect(state.sent).toHaveLength(1);
  state.notices.length = 0;
  await run(monitor, fetchHttp);
  expect(state.sent).toHaveLength(1);
});

it('stays quiet while a rain warning is in force, not for an unrelated warning', async () => {
  const monitor = monitorOf('高明区');
  state.alerts.set('高明区', [{ type: '暴雨', level: '黄色', headline: '暴雨黄色预警' }]);
  await run(monitor, rainy({ 14: [3, 80] }));
  expect(state.sent).toHaveLength(0);
  state.alerts.set('高明区', [{ type: '高温', level: '橙色', headline: '高温橙色预警' }]);
  await run(monitor, rainy({ 14: [3, 80] }));
  expect(state.sent).toHaveLength(1);
});

it('sends nothing and throws nothing when the forecast cannot be read', async () => {
  const down = (async () => new Response('', { status: 502 })) as unknown as typeof fetch;
  await expect(run(monitorOf('高明区'), down)).resolves.toBeNull();
  expect(state.sent).toHaveLength(0);
});

it('caps reminders at two a place and three a group', async () => {
  const stored = (area: string, id: string, hour: number) => ({
    id: state.notices.length + 1,
    area_name: area,
    kind: 'reminder',
    message_id: id,
    start_at: new Date(BASE + hour * HOUR).toISOString(),
    end_at: new Date(BASE + (hour + 1) * HOUR).toISOString(),
    peak_mm: 3,
  });
  const monitor = monitorOf('高明区');
  state.notices.push(stored('高明区', 'a', -3), stored('高明区', 'b', -3));
  await run(monitor, rainy({ 14: [3, 80] }));
  expect(state.sent).toHaveLength(0);
  state.notices.length = 0;
  state.notices.push(stored('甲', 'a', -3), stored('乙', 'b', -3), stored('丙', 'c', -3));
  await run(monitor, rainy({ 14: [3, 80] }));
  expect(state.sent).toHaveLength(0);
});

it('records what the newest forecast still expects for a reminded window', async () => {
  const monitor = monitorOf('高明区');
  await run(monitor, rainy({ 14: [3, 80], 15: [1, 40] }));
  const later = new Date(NOW.getTime() + 30 * 60_000);
  await enqueueWeatherRainReminders(monitor, '2026-09-14', {
    now: later,
    fetchHttp: rainy({ 14: [3, 80], 15: [1, 40] }),
  });
  expect(state.reads.at(-1)?.[2]).toBe(4);
});
