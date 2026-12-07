import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import type { MarkerModel } from '../../components/weather/weatherModel';
import { memorySnapshotBackend } from '../../test/memorySnapshotBackend';
import { __setSnapshotBackendForTest, setSnapshotOwner, writeSnapshot } from '../../lib/snapshotStorage';
import WeatherAlertsPage from './WeatherAlertsPage';

vi.mock('../../components/weather/WeatherMap', () => ({
  default: ({ markers, focusBounds }: { markers: MarkerModel[]; focusBounds: number[] }) => (
    <div data-testid="map" data-focus-bounds={focusBounds.join(',')}>
      <ul>
        {markers.map((m) => (
          <li key={m.id} data-marker={m.id}>
            {`${m.name} ${m.temperatureC === null ? '-' : Math.round(m.temperatureC)} chance:${m.chance ?? ''} badges:${m.badges.length}`}
          </li>
        ))}
      </ul>
    </div>
  ),
}));

afterEach(() => vi.restoreAllMocks());

const NOW = '2026-11-03T06:20:00.000Z';
const START = Date.parse('2026-11-03T06:00:00.000Z');
const HOUR = 3_600_000;
const reading = (temperatureC: number) => ({ temperatureC, code: 3, isDay: true });
const at = (iso: string) => (Date.parse(iso) - START) / HOUR;

function warning(id: string, type: string, expiresAt: string | null) {
  return {
    id,
    type,
    level: '黄色',
    headline: `${type}黄色预警`,
    provider: 'china-weather',
    issuedAt: '2026-11-03T05:00:00.000Z',
    expiresAt,
    url: `https://example.invalid/${id}`,
    partial: false,
  };
}

let alphaDigest: string[] = [];

function overview(mapboxToken: string | null) {
  return {
    generatedAt: NOW,
    mapboxToken,
    groups: [
      {
        id: 'g1',
        bounds: [113.9, 22.4, 114.1, 22.6],
        places: [
          {
            id: 'Alpha Town',
            name: 'Alpha Town',
            latitude: 22.5,
            longitude: 114,
            focus: true,
            timeZone: 'UTC',
            current: reading(24),
            warnings: [warning('rain', '暴雨', '2026-11-03T10:00:00.000Z')],
            today: [],
            digestLines: alphaDigest,
            towns: [
              {
                id: 'north',
                name: 'North Village',
                latitude: 22.55,
                longitude: 114,
                focus: false,
                current: reading(25),
                warnings: [],
              },
            ],
          },
          {
            id: 'Beta Town',
            name: 'Beta Town',
            latitude: 22.52,
            longitude: 114.02,
            focus: true,
            timeZone: 'UTC',
            current: reading(27),
            warnings: [],
            today: [],
            towns: [],
          },
        ],
      },
      {
        id: 'g2',
        bounds: [-71.2, 42.2, -71, 42.4],
        places: [
          {
            id: 'Gamma City',
            name: 'Gamma City',
            latitude: 42.3,
            longitude: -71.1,
            focus: true,
            timeZone: 'UTC',
            current: reading(9),
            warnings: [],
            today: [],
            towns: [],
          },
        ],
      },
    ],
  };
}

const COUNT = 77;
const hours = Array.from({ length: COUNT }, (_, i) => new Date(START + i * HOUR).toISOString());

function forecast(location: string) {
  const wet = location === 'Alpha Town';
  const first = at('2026-11-04T15:00:00Z');
  const last = at('2026-11-04T21:00:00Z');
  const series = {
    temperatureC: Array.from({ length: COUNT }, (_, i) => 20 + (i % 10)),
    code: Array(COUNT).fill(3),
    isDay: Array(COUNT).fill(true),
  };
  return {
    location,
    hours,
    places: {
      [location]: {
        ...series,
        precipitationMm: Array.from({ length: COUNT }, (_, i) => (wet && i >= first && i <= last ? 0.2 : 0)),
        precipitationProbability: Array.from({ length: COUNT }, (_, i) =>
          wet ? (i === first + 3 ? 84 : 10 + (i % 5)) : 90,
        ),
      },
      north: series,
    },
  };
}

const AQI = (value: number) => ({
  standard: 'us-aqi',
  modelled: true,
  current: { time: NOW, usAqi: value, pm2_5: 31.2, pm10: 50, ozone: 70, nitrogen_dioxide: 12 },
  hourly: { startAt: hours[0], usAqi: Array.from({ length: COUNT }, () => 134) },
  periods: { today: 113, tomorrow: 140, dayAfter: 102 },
});

function outlook(location: string, parts: Partial<Record<'days' | 'periods' | 'nowcast' | 'air', unknown>> = {}) {
  const wet = location === 'Alpha Town';
  const cell = (i: number, mm: number) => ({
    endAt: new Date(Date.parse(NOW) + (i + 1) * 900_000).toISOString(),
    precipitationMm: mm,
  });
  return {
    location,
    generatedAt: NOW,
    timeZone: 'UTC',
    days: Array.from({ length: 7 }, (_, i) => ({
      date: `2026-11-0${3 + i}`,
      code: 61,
      lowC: 22,
      highC: 30,
      precipitationMm: i === 1 ? 1.4 : 0,
      precipitationProbability: i === 1 ? 84 : 12,
    })),
    periods: [
      { key: 'today', precipitationMm: 0, maxProbability: wet ? 20 : 95 },
      { key: 'tomorrow', precipitationMm: wet ? 1.4 : 0, maxProbability: wet ? 84 : 90 },
      { key: 'dayAfter', precipitationMm: 0, maxProbability: 15 },
    ],
    nowcast: {
      stepMinutes: 15,
      interpolated: true,
      cells: Array.from({ length: 8 }, (_, i) => cell(i, wet && i >= 2 ? 0.4 : 0)),
    },
    air: AQI(location === 'Alpha Town' ? 96 : 160),
    ...parts,
  };
}

const HISTORY = {
  days: 7,
  alerts: [
    {
      place: 'Alpha Town',
      headline: '雷雨大风黄色预警',
      type: '雷雨大风',
      level: '黄色',
      url: 'https://example.invalid/old',
      startedAt: '2026-11-01T09:30:00.000Z',
      endedAt: '2026-11-01T15:10:00.000Z',
      endReason: 'cleared',
    },
  ],
};

function respond(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as Response;
}

function installFetch(token: string | null, parts: Parameters<typeof outlook>[1] = {}, failOutlook = false) {
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/overview')) return Promise.resolve(respond(overview(token)));
    if (url.includes('/forecast'))
      return Promise.resolve(respond(forecast(decodeURIComponent(url.split('location=')[1]))));
    if (url.includes('/outlook'))
      return Promise.resolve(
        failOutlook ? respond({}, 500) : respond(outlook(decodeURIComponent(url.split('location=')[1]), parts)),
      );
    if (url.includes('/alerts/history')) return Promise.resolve(respond(HISTORY));
    return Promise.resolve(respond({}, 404));
  }) as unknown as typeof fetch;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/m/weather-alerts']}>
      <WeatherAlertsPage />
    </MemoryRouter>,
  );
}

const tab = (id: string) => document.querySelector(`[data-place-tab="${id}"]`) as HTMLElement;
const TITLE = '明天 14 时至 21 时可能下雨，全天累计约 1.4 mm';

describe('WeatherAlertsPage', () => {
  it('writes the rain conclusion with concrete hours, the whole-day total and the highest probability', async () => {
    installFetch('pk.test');
    renderPage();
    const title = await screen.findByText(TITLE);
    expect(title).toBeInTheDocument();
    expect(screen.getByText('单小时概率最高 84%。')).toBeInTheDocument();
  });

  it('puts every place in one row of tabs, each map included, with a warning badge', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const row = screen.getByRole('group', { name: '地点' });
    expect(
      within(row)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Alpha Town', 'Beta Town', 'Gamma City']);
    expect(tab('Alpha Town')).toHaveAttribute('aria-pressed', 'true');
    expect(tab('Alpha Town').querySelector('span[aria-hidden]')).not.toBeNull();
    expect(tab('Beta Town').querySelector('span[aria-hidden]')).toBeNull();
  });

  it('heads the detail with the selected place and its weather now, whatever moment the chart shows', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const detail = document.querySelector('[data-weather-detail]') as HTMLElement;
    const heading = within(detail).getByRole('heading', { level: 2 });
    expect(heading).toHaveTextContent('Alpha Town');
    expect(within(heading.parentElement as HTMLElement).getByText('24°')).toBeInTheDocument();
    fireEvent.keyDown(document.querySelector('[data-forecast-chart]') as HTMLElement, { key: 'ArrowRight' });
    expect(within(heading.parentElement as HTMLElement).getByText('24°')).toBeInTheDocument();
  });

  it('moves the map to the selected place and its towns', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const bounds = () => screen.getByTestId('map').getAttribute('data-focus-bounds')?.split(',').map(Number) ?? [];
    await screen.findByTestId('map');
    expect(bounds()[1]).toBeCloseTo(22.4);
    fireEvent.click(tab('Beta Town'));
    expect(bounds()[0]).toBeCloseTo(113.92);
  });

  it('keeps the moment when another place of the same map is selected and starts over on another map', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const reading = () => document.querySelector('[data-chart-reading]') as HTMLElement;
    fireEvent.keyDown(document.querySelector('[data-forecast-chart]') as HTMLElement, { key: 'ArrowRight' });
    expect(within(reading()).getByText('今天 7 时')).toBeInTheDocument();
    fireEvent.click(tab('Beta Town'));
    await screen.findByText('未来 3 天预计没有雨', { selector: 'h3' });
    expect(within(reading()).getByText('今天 7 时')).toBeInTheDocument();
    fireEvent.click(tab('Gamma City'));
    await screen.findByRole('heading', { level: 2, name: 'Gamma City' });
    await waitFor(() => expect(within(reading()).getByText('现在')).toBeInTheDocument());
  });

  it('says nothing about rain when the forecast rain is zero however high the probability', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    fireEvent.click(tab('Beta Town'));
    const title = await screen.findByText('未来 3 天预计没有雨', { selector: 'h3' });
    expect(title).toBeInTheDocument();
    expect(screen.getByText('单小时概率最高 90%。')).toBeInTheDocument();
    expect(within(document.querySelector('[data-weather-detail]') as HTMLElement).queryByText(/可能下雨/)).toBeNull();
  });

  it('shows the start time and the quarter-hour bars when it rains in the next two hours, and one sentence when it does not', async () => {
    installFetch('pk.test');
    renderPage();
    expect(await screen.findByText('预计 6 时 50 分开始有雨。')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-nowcast-cell]')).toHaveLength(6);
    expect(screen.queryByText(/不是雷达/)).toBeNull();
    fireEvent.click(tab('Beta Town'));
    expect(await screen.findByText('未来 2 小时预计没有雨。')).toBeInTheDocument();
    expect(document.querySelector('[data-nowcast]')).toBeNull();
  });

  it('scales the chance of rain from 0 to 100 percent and rain in mm, each plot under its own name', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const plot = (name: string) => document.querySelector(`[data-plot="${name}"]`) as HTMLElement;
    for (const text of ['100%', '50%', '0%', '降水概率'])
      expect(within(plot('chance')).getByText(text)).toBeInTheDocument();
    for (const text of ['1 mm', '0 mm', '每小时雨量']) expect(within(plot('rain')).getByText(text)).toBeInTheDocument();
    expect(within(plot('temperature')).getByText('气温')).toBeInTheDocument();
  });

  it('shows the chosen moment on the map and on its axis', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const chart = document.querySelector('[data-forecast-chart]') as HTMLElement;
    expect(document.querySelector('[data-selected-hour="0"]')).not.toBeNull();
    const before = (await screen.findByText(/^Alpha Town \d+ chance:\d+/)).textContent;
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    expect(document.querySelector('[data-selected-hour="2"]')).not.toBeNull();
    expect(chart).toHaveAttribute('aria-valuetext', '今天 8 时');
    expect(screen.getByText(/^Alpha Town \d+ chance:\d+/).textContent).not.toBe(before);
    fireEvent.keyDown(chart, { key: 'Home' });
    expect(document.querySelector('[data-selected-hour="0"]')).not.toBeNull();
  });

  it('folds the pollutant note and the warning record until asked', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    expect(document.querySelector('[data-air-details]')).toBeNull();
    expect(screen.queryByText('雷雨大风黄色预警')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '现在的污染物浓度' }));
    expect(screen.queryByText(/不能和 AQI/)).toBeNull();
    const details = document.querySelector('[data-air-details]') as HTMLElement;
    expect(within(details).getByText('31.2')).toBeInTheDocument();
    expect(within(details).getAllByText('μg/m³')).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: '最近 7 天 1 条记录' }));
    expect(screen.getByText('雷雨大风黄色预警')).toBeInTheDocument();
  });

  it('labels the air bands with their names and keeps the breakdown by period', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const panel = document.querySelector('[data-air-panel]') as HTMLElement;
    expect(within(panel).getByText('今天余下最高')).toBeInTheDocument();
    expect(within(panel).getByText('113')).toBeInTheDocument();
    expect(within(panel).getByText('140')).toBeInTheDocument();
    expect(within(panel).getByText('102')).toBeInTheDocument();
    expect(panel.querySelector('[data-air-band="moderate"]')).not.toBeNull();
    expect(panel.querySelector('[data-air-band="sensitive"]')).not.toBeNull();
  });

  it("opens with what this morning's digest said, instead of the rain conclusion", async () => {
    alphaDigest = ['比昨天冷 8°，早上出门加件外套', '阵风 7 级，骑车和户外小心'];
    try {
      installFetch('pk.test');
      renderPage();
      expect(await screen.findByText('比昨天冷 8°，早上出门加件外套')).toBeInTheDocument();
      expect(screen.getByText('阵风 7 级，骑车和户外小心')).toBeInTheDocument();
      expect(screen.queryByText(TITLE)).toBeNull();
    } finally {
      alphaDigest = [];
    }
  });

  it('folds the data and map sources into one row and writes no source sentence', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const sources = document.querySelector('[data-weather-sources]') as HTMLDetailsElement;
    expect(sources.open).toBe(false);
    expect(within(sources).getByText('数据和地图来源')).toBeInTheDocument();
    expect(within(sources).getByText('© OpenStreetMap')).toBeInTheDocument();
    expect(screen.queryByText(/数据来自 Open-Meteo/)).toBeNull();
  });

  it('writes the week with its own measures', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const week = document.querySelector('[data-week]') as HTMLElement;
    expect(within(week).getByText('今天全天')).toBeInTheDocument();
    expect(within(week).getByText('最高概率')).toBeInTheDocument();
    expect(within(week).getByText('累计雨量')).toBeInTheDocument();
    expect(within(week).getByText('气温')).toBeInTheDocument();
    expect(screen.queryByText(/最低至最高/)).toBeNull();
    expect(within(week).getAllByText('22~30°').length).toBe(7);
    expect(within(week).getByText('1.4 mm')).toBeInTheDocument();
  });

  it('hides only the block whose part could not be read', async () => {
    installFetch('pk.test', { air: null, days: null, nowcast: null });
    renderPage();
    await screen.findByText(TITLE);
    expect(document.querySelector('[data-air-panel]')).toBeNull();
    expect(document.querySelector('[data-week]')).toBeNull();
    expect(document.querySelector('[data-nowcast-sentence]')).toBeNull();
    expect(document.querySelector('[data-forecast-chart]')).not.toBeNull();
    expect(document.querySelector('[data-warnings-panel]')).not.toBeNull();
  });

  it('still shows the tabs, chart and warnings when the whole outlook fails', async () => {
    installFetch('pk.test', {}, true);
    renderPage();
    await waitFor(() => expect(document.querySelector('[data-forecast-chart]')).not.toBeNull());
    expect(document.querySelector('[data-air-panel]')).toBeNull();
    expect(document.querySelector('[data-week]')).toBeNull();
    expect(tab('Alpha Town')).toBeInTheDocument();
  });

  it('shows no map without a token, and the rest unchanged', async () => {
    installFetch(null);
    renderPage();
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.queryByTestId('map')).toBeNull();
    expect(document.querySelector('[data-forecast-chart]')).not.toBeNull();
    expect(document.querySelector('[data-week]')).not.toBeNull();
  });

  it('reads the chosen hour with every value at its own measure', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const chart = document.querySelector('[data-forecast-chart]') as HTMLElement;
    fireEvent.keyDown(chart, { key: 'ArrowRight' });
    const reading = document.querySelector('[data-chart-reading]') as HTMLElement;
    expect(within(reading).getByText('今天 7 时')).toBeInTheDocument();
    expect(within(reading).getByText('气温')).toBeInTheDocument();
    expect(within(reading).getByText('6 至 7 时雨量')).toBeInTheDocument();
    expect(within(reading).getByText('0 mm')).toBeInTheDocument();
    expect(within(reading).getByText('6 至 7 时降水概率')).toBeInTheDocument();
    expect(within(reading).getByText('134')).toBeInTheDocument();
  });

  it('reads the chosen hour even when the pointer rested on another one', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const chart = document.querySelector('[data-forecast-chart]') as HTMLElement;
    const reading = () => document.querySelector('[data-chart-reading]') as HTMLElement;
    fireEvent.pointerMove(chart, { clientX: 400, buttons: 0 });
    expect(within(reading()).queryByText('现在')).toBeNull();
    fireEvent.keyDown(chart, { key: 'Home' });
    expect(within(reading()).getByText('现在')).toBeInTheDocument();
  });

  it('puts no separator symbols in the page text', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    fireEvent.click(screen.getByRole('button', { name: '现在的污染物浓度' }));
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/[·•→←▲▼✕✓●★≈…]/);
  });

  it('draws a yellow warning from a Chinese source on a yellow badge', async () => {
    installFetch('pk.test');
    renderPage();
    await screen.findByText(TITLE);
    const badge = tab('Alpha Town').querySelector('span[aria-hidden][style*="background"]') as HTMLElement;
    expect(badge.style.background).toBe('rgb(244, 211, 94)');
  });

  describe('on a wide screen with a token', () => {
    it('floats the place panel and the 48 hours over the map and names the place in the reading', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width: 1024px'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      installFetch('pk.test');
      renderPage();
      await screen.findByText(TITLE);
      const hours = document.querySelector('[data-weather-hours]') as HTMLElement;
      const panel = document.querySelector('[data-weather-panel]') as HTMLElement;
      expect(panel.contains(hours)).toBe(false);
      await waitFor(() =>
        expect(
          within(document.querySelector('[data-weather-hours]') as HTMLElement).queryByRole('slider'),
        ).not.toBeNull(),
      );
      expect(
        within(document.querySelector('[data-chart-reading]') as HTMLElement).getByText('Alpha Town'),
      ).toBeInTheDocument();
      vi.unstubAllGlobals();
    });
  });

  describe('refresh failure', () => {
    it('keeps the data, shows the retry banner once the automatic retry fails too, and clears it after a successful retry', async () => {
      installFetch('pk.test');
      renderPage();
      await screen.findByText(TITLE);
      expect(document.querySelector('[data-refresh-failed]')).toBeNull();

      let down = true;
      const working = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const impl = working.getMockImplementation() as (input: RequestInfo | URL) => Promise<Response>;
      working.mockImplementation((input: RequestInfo | URL) =>
        down && String(input).includes('/overview') ? Promise.reject(new TypeError('Failed to fetch')) : impl(input),
      );
      fireEvent(window, new Event('online'));

      const banner = await waitFor(
        () => {
          const node = document.querySelector('[data-refresh-failed]');
          expect(node).not.toBeNull();
          return node as HTMLElement;
        },
        { timeout: 4000 },
      );
      expect(banner).toHaveTextContent('刷新失败，网络可能不稳定。');
      const line = document.querySelector('[data-page-freshness]') as HTMLElement;
      expect(line.getAttribute('data-freshness-state')).toBe('failed');
      expect(line).toHaveTextContent('刚才的数据');
      expect(line.querySelector('svg')).toBeNull();
      expect(screen.getByText(TITLE)).toBeInTheDocument();

      down = false;
      fireEvent.click(within(banner).getByRole('button', { name: '重试' }));
      await waitFor(() => expect(document.querySelector('[data-refresh-failed]')).toBeNull());
      expect(screen.getByText(TITLE)).toBeInTheDocument();
      expect(document.querySelector('[data-page-freshness]')).toHaveTextContent('刚刚更新');
    });
  });

  describe('phone snapshot', () => {
    it('paints the stored overview with its age before the read answers, then confirms it', async () => {
      const backend = memorySnapshotBackend();
      __setSnapshotBackendForTest(backend);
      await setSnapshotOwner('passkey:alice');
      await writeSnapshot(
        '/api/runtime-board/weather-alerts/overview',
        1,
        overview('pk.test'),
        Date.now() - 6 * 60_000,
      );
      __setSnapshotBackendForTest(backend);

      installFetch('pk.test');
      const real = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const impl = real.getMockImplementation() as (input: RequestInfo | URL) => Promise<Response>;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      real.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input).includes('/overview')) await gate;
        return impl(input);
      });
      renderPage();
      expect(await screen.findByText(TITLE)).toBeInTheDocument();
      const line = document.querySelector('[data-page-freshness]') as HTMLElement;
      expect(line).toHaveTextContent('6 分钟前的数据，正在更新');
      expect(line.querySelector('svg')).not.toBeNull();

      release();
      await waitFor(() => expect(line).toHaveTextContent('刚刚更新'));
      expect(line.querySelector('svg')).toBeNull();
      __setSnapshotBackendForTest(undefined);
    });
  });
});
