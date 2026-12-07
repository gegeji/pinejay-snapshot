import { renderMessage } from '../../../src/shared/i18n/render';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import UsagePage from './UsagePage';
import { webI18n } from '../i18n';
import type { UsageRollup, UsageSeriesRow, UsageSummary } from '../hooks/useUsageLens';

afterEach(async () => {
  cleanup();
  await webI18n.changeLanguage('zh-CN');
  vi.restoreAllMocks();
});

function rollup(over: Partial<UsageRollup> = {}): UsageRollup {
  return {
    tokensIn: 100,
    tokensOut: 40,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    cacheReadKnownTurns: 3,
    cacheWriteKnownTurns: 2,
    costUsd: 0.25,
    costKnown: true,
    costKnownTurns: 3,
    estimatedCostUsd: 0,
    turnCount: 3,
    ...over,
  };
}

function row(over: Partial<UsageSeriesRow> & Pick<UsageSeriesRow, 'bucket' | 'key'>): UsageSeriesRow {
  return {
    tokensIn: 100,
    tokensOut: 50,
    cacheReadTokens: 70,
    cacheWriteTokens: 5,
    cacheReadKnownTurns: 2,
    cacheWriteKnownTurns: 1,
    costUsd: 0.2,
    costKnownTurns: 2,
    estimatedCostUsd: 0,
    turns: 2,
    ...over,
  };
}

const SUMMARY: UsageSummary = {
  today: rollup({ tokensIn: 1000, tokensOut: 500 }),
  last7d: rollup({ tokensIn: 8000, tokensOut: 3000 }),
  thisMonth: rollup({ tokensIn: 20000, tokensOut: 9000, estimatedCostUsd: 0.05, costUsd: 1.2 }),
  allTime: rollup({ tokensIn: 50000, tokensOut: 22000, costUsd: 3.4, hasPreCutoverTurns: true }),
  usageAccountingCutoverAt: '2026-09-08T18:08:18.000Z',
  hasPreCutoverTurns: true,
};

const SERIES: UsageSeriesRow[] = [
  row({ bucket: '2026-07-02', key: 'feed_intel', tokensIn: 900, tokensOut: 400, costUsd: 0.4 }),
  row({ bucket: '2026-07-02', key: 'chronicle_agent', tokensIn: 800, tokensOut: 300, costUsd: 0.3 }),
  row({ bucket: '2026-07-02', key: 'hermes_agent', tokensIn: 700, tokensOut: 200 }),
  row({ bucket: '2026-07-02', key: 'g4', tokensIn: 600, tokensOut: 100 }),
  row({ bucket: '2026-07-02', key: 'g5', tokensIn: 500, tokensOut: 50 }),
  row({ bucket: '2026-07-02', key: 'g6', tokensIn: 400, tokensOut: 40 }),
  row({ bucket: '2026-07-02', key: 'g7', tokensIn: 300, tokensOut: 30 }),
  row({ bucket: '2026-07-02', key: 'g8', tokensIn: 200, tokensOut: 20, estimatedCostUsd: 0.02, costUsd: 0.02 }),
];

function stub(summary: UsageSummary = SUMMARY, series: UsageSeriesRow[] = SERIES): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/runtime-board/usage/summary') {
      return { ok: true, status: 200, json: async () => summary } as Response;
    }
    if (url.startsWith('/api/runtime-board/usage/series')) {
      return { ok: true, status: 200, json: async () => series } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }) as unknown as typeof fetch;
}

function renderPage(initial = '/usage') {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <UsagePage />
    </MemoryRouter>,
  );
}

function choose(name: string, value: string) {
  fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
}

function pickTableView(label = '逐日明细') {
  fireEvent.click(within(screen.getByRole('group', { name: '表格' })).getByRole('button', { name: label }));
}

describe('UsagePage', () => {
  it('updates a structured load failure without displaying diagnostics or retrying on locale change', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('原始账本错误 / raw-ledger-error');
    });
    renderPage();
    await screen.findByText('无法读取用量汇总，请重试。');
    expect(screen.queryByText(/raw-ledger-error/)).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    const requests = vi.mocked(fetch).mock.calls.length;
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByText('Usage totals could not be read. Please retry.')).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
  });

  it('updates an open model and cost view without changing accounting data, controls or requests', async () => {
    stub();
    renderPage();
    await screen.findByText('按智能体分日用量');
    choose('维度', 'model');
    await screen.findByText('按模型分日用量');
    choose('指标', 'cost');
    pickTableView();
    await waitFor(() => expect(document.querySelector('[data-usage-row][data-model="feed_intel"]')).toBeTruthy());
    const before = document.getElementById('nanoclaw-usage-snapshot')!.textContent;
    const requests = vi.mocked(fetch).mock.calls.length;
    const rowBefore = document.querySelector('[data-usage-row][data-model="feed_intel"]')!;
    const dataBefore = Array.from(rowBefore.attributes)
      .filter((a) => a.name.startsWith('data-'))
      .map((a) => [a.name, a.value]);
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByText('Daily usage by model')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Dimension' })).toHaveValue('model');
    expect(screen.getByRole('combobox', { name: 'Metric' })).toHaveValue('cost');
    expect(screen.getByText('Other (5 models combined)')).toBeTruthy();
    expect(screen.getByText(/accounting cutover is 09\/09\/2026, 02:08 \(UTC\+8\)/)).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'API amount' })).toBeTruthy();
    expect(document.getElementById('nanoclaw-usage-snapshot')!.textContent).toBe(before);
    expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
    const rowAfter = document.querySelector('[data-usage-row][data-model="feed_intel"]')!;
    expect(
      Array.from(rowAfter.attributes)
        .filter((a) => a.name.startsWith('data-'))
        .map((a) => [a.name, a.value]),
    ).toEqual(dataBefore);
  });

  it('draws the stacked chart as an SVG inside the chart frame with a y-axis', async () => {
    stub();
    renderPage();
    await screen.findByText('按智能体分日用量');
    const chart = document.querySelector('svg[data-usage-chart]')!;
    expect(chart).toBeTruthy();
    expect(chart.closest('section')?.className).toContain('rounded-md');
    expect(chart.querySelectorAll(':scope > g > line')).toHaveLength(5);
    expect(within(chart as unknown as HTMLElement).getByText('0')).toBeTruthy();
  });

  it('colours the three largest agents on the chart ramp and folds the rest into a neutral tail', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-02T12:00:00+08:00'));
    try {
      stub();
      renderPage();
      await screen.findByText('按智能体分日用量');
      const segments = await waitFor(() => {
        const shapes = document.querySelectorAll(
          'svg[data-usage-chart] [data-usage-bucket="2026-07-02"] [fill^="var(--chart"]',
        );
        expect(shapes).toHaveLength(4);
        return Array.from(shapes);
      });
      expect(segments.map((rect) => rect.getAttribute('fill'))).toEqual([
        'var(--chart-1)',
        'var(--chart-2)',
        'var(--chart-3)',
        'var(--chart-other)',
      ]);
      expect(segments.some((shape) => shape.hasAttribute('stroke'))).toBe(false);
      expect(segments.map((shape) => shape.tagName.toLowerCase())).toEqual(['rect', 'rect', 'rect', 'path']);
      const [bottom, second] = segments.map((rect) => ({
        y: Number(rect.getAttribute('y')),
        height: Number(rect.getAttribute('height')),
      }));
      expect(second.y + second.height).toBeCloseTo(bottom.y);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders the four period facts with token totals and the collection start', async () => {
    stub();
    renderPage();
    await screen.findByText('今日');
    expect(screen.getByText('近 7 天')).toBeTruthy();
    expect(screen.getByText('本月')).toBeTruthy();
    expect(screen.getByText('累计（自 2026-06-30）')).toBeTruthy();
    const today = document.querySelector('[data-usage-period-fact]') as HTMLElement;
    expect(today).toHaveTextContent(/1\.5K\s*token/);
    expect(today.innerHTML).not.toContain('font-mono');
  });

  it('labels the all-time cost as a lower bound when historical turns predate the cutover', async () => {
    stub();
    renderPage();
    expect(await screen.findByText(/累计成本为下限：统计分界为 2026\/09\/09 02:08/)).toBeTruthy();
    expect(screen.getByText(/≥ \$3.40/)).toBeTruthy();
  });

  it('discloses the 其他 merge in the legend', async () => {
    stub();
    renderPage();
    await screen.findByText('今日');
    const legend = document.querySelector('[data-chart-legend]') as HTMLElement;
    expect(within(legend).getByText('其他（合并 5 个智能体）')).toBeTruthy();
    expect(within(legend).getByText('feed_intel')).toBeTruthy();
  });

  it('groups detail rows into date bands and names what the collapsed rows cover', async () => {
    stub(SUMMARY, [
      ...SERIES,
      row({ bucket: '2026-07-01', key: 'feed_intel', tokensIn: 50, tokensOut: 5 }),
      row({ bucket: '2026-07-01', key: 'g4', tokensIn: 40, tokensOut: 4 }),
    ]);
    renderPage();
    await screen.findByText('今日');
    pickTableView();
    const band = document.querySelector('[data-usage-band="2026-07-02"]') as HTMLElement;
    expect(band).toHaveTextContent('07-02');
    expect(band).toHaveTextContent('8 个智能体');
    expect(document.querySelector('[data-usage-band="2026-07-01"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '显示更早 1 天的 2 行' }));
    expect(document.querySelector('[data-usage-band="2026-07-01"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-usage-row]')).toHaveLength(10);
  });

  it('emits per-row agent-readable data-* on the detail table', async () => {
    stub();
    renderPage();
    await screen.findByText('今日');
    pickTableView();
    const feedRow = document.querySelector('[data-usage-row][data-group="feed_intel"]')!;
    expect(feedRow).toHaveAttribute('data-bucket', '2026-07-02');
    expect(feedRow).toHaveAttribute('data-tokens-in', '900');
    expect(feedRow).toHaveAttribute('data-tokens-out', '400');
    expect(feedRow).toHaveAttribute('data-cache-read-tokens', '70');
    expect(feedRow).toHaveAttribute('data-cache-write-known-turns', '1');
    expect(feedRow).toHaveAttribute('data-cost-usd', '0.4');
    expect(feedRow).toHaveAttribute('data-cost-estimated', 'false');
    const g8 = document.querySelector('[data-usage-row][data-group="g8"]')!;
    expect(g8).toHaveAttribute('data-cost-estimated', 'true');
  });

  it('links each agent row to its own /groups/:id home page', async () => {
    stub();
    renderPage();
    await screen.findByText('今日');
    const totalRow = document.querySelector('[data-usage-total-row][data-group="feed_intel"]') as HTMLElement;
    const totalLinks = within(totalRow).getAllByRole('link', { name: 'feed_intel' });
    expect(totalLinks.length).toBeGreaterThan(0);
    for (const link of totalLinks) expect(link.getAttribute('href')).toBe('/groups/feed_intel');
    pickTableView();
    const feedRow = document.querySelector('[data-usage-row][data-group="feed_intel"]') as HTMLElement;
    for (const link of within(feedRow).getAllByRole('link', { name: 'feed_intel' })) {
      expect(link.getAttribute('href')).toBe('/groups/feed_intel');
    }
  });

  it('switches to model-by-day aggregation and marks model rows without a fake sessions link', async () => {
    stub();
    renderPage();
    await screen.findByText('按智能体分日用量');

    choose('维度', 'model');
    await screen.findByText('按模型分日用量');
    await waitFor(() => {
      const urls = vi.mocked(globalThis.fetch).mock.calls.map((call) => String(call[0]));
      expect(urls.some((url) => url.includes('groupBy=model'))).toBe(true);
    });
    pickTableView();

    const modelRow = document.querySelector('[data-usage-row][data-model="feed_intel"]') as HTMLElement;
    expect(modelRow).toHaveAttribute('data-dimension', 'model');
    expect(within(modelRow).queryByRole('link')).toBeNull();
    expect(document.getElementById('nanoclaw-usage-snapshot')).toHaveAttribute('data-group-by', 'model');
  });

  it('emits the #nanoclaw-usage-snapshot JSON island mirroring series+summary (INV-003)', async () => {
    stub();
    renderPage();
    await screen.findByText('今日');
    const embed = document.getElementById('nanoclaw-usage-snapshot')!;
    expect(embed.getAttribute('type')).toBe('application/json');
    const parsed = JSON.parse(embed.textContent ?? '{}') as {
      series: UsageSeriesRow[];
      summary: UsageSummary;
      collectionStart: string;
    };
    expect(parsed.series).toHaveLength(8);
    expect(parsed.summary.allTime.tokensIn).toBe(50000);
    expect(parsed.collectionStart).toBe('2026-06-30');
  });

  it('shows an empty-window notice when the series is empty', async () => {
    stub(SUMMARY, []);
    renderPage();
    await screen.findByText('今日');
    expect(screen.getByText('该窗口内还没有用量记录。')).toBeTruthy();
  });
});

async function usageEngine() {
  const { default: i18next } = await import('i18next');
  const { overviewUsageResources } = await import('../../../src/shared/i18n/overview-usage-copy');
  const { productErrorResources } = await import('../../../src/shared/i18n/product-error-copy');
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(overviewUsageResources).map(([locale, value]) => [
        locale,
        {
          translation: {
            ...value.translation,
            ...productErrorResources[locale as keyof typeof productErrorResources].translation,
          },
        },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    interpolation: { escapeValue: false },
  });
  return engine;
}

describe('UsagePage complete four-language slice', () => {
  it('retains model/cost/month selection and expanded rows while translating nested footer and read failures', async () => {
    const { I18nextProvider } = await import('react-i18next');
    const { overviewUsageResources } = await import('../../../src/shared/i18n/overview-usage-copy');
    const { productErrorResources } = await import('../../../src/shared/i18n/product-error-copy');
    const engine = await usageEngine();
    const many = Array.from({ length: 40 }, (_, i) =>
      row({ bucket: i < 30 ? '2026-07-02' : '2026-07-01', key: `Model 原名 ${i}`, tokensIn: i + 12003 }),
    );
    stub(SUMMARY, many);
    const successful = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input, init) =>
      String(input).includes('/series')
        ? ({
            ok: true,
            status: 200,
            json: async () =>
              String(input).includes('granularity=month')
                ? many.map((value, i) => ({ ...value, bucket: i < 30 ? '2026-07' : '2026-06' }))
                : many,
          } as Response)
        : successful(input, init),
    );
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('按智能体分日用量');
    choose('维度', 'model');
    await screen.findByText('按模型分日用量');
    choose('指标', 'cost');
    fireEvent.click(within(screen.getByRole('group', { name: '粒度' })).getByRole('button', { name: '按月' }));
    await screen.findByText('按模型分月用量');
    pickTableView('逐月明细');
    const footer = screen.getByRole('button', { name: /显示.*行/ });
    expect(footer.textContent).toContain('其余');
    const requests = vi.mocked(fetch).mock.calls.length;
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = overviewUsageResources[locale].translation.usage;
      expect(screen.getByText(copy.modelMonth)).toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: copy.dimension })).toHaveValue('model');
      expect(screen.getByRole('combobox', { name: copy.metric })).toHaveValue('cost');
      expect(
        within(screen.getByRole('group', { name: copy.granularity })).getByRole('button', { name: copy.segmentMonth }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(
        within(screen.getByRole('group', { name: copy.tableView })).getByRole('button', { name: copy.viewMonths }),
      ).toHaveAttribute('aria-pressed', 'true');
      const inBucket = renderMessage(engine, {
        key: 'usage.moreRows.inBucket',
        params: { bucket: '2026-07', count: renderMessage(engine, { key: 'usage.bandCountModel', params: { n: 22 } }) },
      });
      const earlier = engine.t('usage.moreRows.earlier', { span: engine.t('usage.span.months', { n: 1, count: 1 }) });
      expect(footer.textContent).toBe(engine.t('usage.moreRows.both', { inBucket, earlier, rows: 32, count: 32 }));
      expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
    }
    fireEvent.click(footer);
    expect(document.querySelectorAll('[data-usage-row]')).toHaveLength(40);
    const snapshot = document.getElementById('nanoclaw-usage-snapshot')!.textContent;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('private-db-diagnostic');
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('无法读取用量汇总，请重试。');
    const retryRequests = vi.mocked(fetch).mock.calls.length;
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(
        screen.getByText(productErrorResources[locale].translation.productError.usageSummaryReadFailed),
      ).toBeInTheDocument();
      expect(document.querySelectorAll('[data-usage-row]')).toHaveLength(40);
      expect(document.getElementById('nanoclaw-usage-snapshot')!.textContent).toBe(snapshot);
      expect(screen.queryByText(/private-db-diagnostic/)).toBeNull();
      expect(vi.mocked(fetch).mock.calls.length).toBe(retryRequests);
    }
  });
  it('keeps pending refresh busy across a four-language switch without restarting the request', async () => {
    const { I18nextProvider } = await import('react-i18next');
    const { overviewUsageResources } = await import('../../../src/shared/i18n/overview-usage-copy');
    const engine = await usageEngine();
    stub();
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('按智能体分日用量');
    let resolve!: (response: Response) => void;
    const pending = new Promise<Response>((done) => {
      resolve = done;
    });
    globalThis.fetch = vi.fn(async (input) =>
      String(input).includes('/summary') ? pending : ({ ok: true, status: 200, json: async () => SERIES } as Response),
    );
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(
        screen.getByRole('button', { name: overviewUsageResources[locale].translation.usage.refresh }),
      ).toBeDisabled();
      expect(vi.mocked(fetch).mock.calls.length).toBe(2);
    }
    await act(async () => resolve({ ok: true, status: 200, json: async () => SUMMARY } as Response));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新' })).toBeEnabled());
  });
});

it('reports unpriced turns instead of a zero or blank cost across all four languages', async () => {
  const { I18nextProvider } = await import('react-i18next');
  const { overviewUsageResources } = await import('../../../src/shared/i18n/overview-usage-copy');
  const engine = await usageEngine();
  stub(
    {
      ...SUMMARY,
      today: rollup({ costUsd: 0, costKnown: false, costKnownTurns: 0 }),
      last7d: rollup({ costUsd: 0, costKnown: true }),
    },
    [
      row({ bucket: '2026-07-02', key: 'Unknown 原名', costUsd: 0, costKnownTurns: 0 }),
      row({ bucket: '2026-07-02', key: 'Zero 原名', costUsd: 0 }),
    ],
  );
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter>
        <UsagePage />
      </MemoryRouter>
    </I18nextProvider>,
  );
  await screen.findByText('成本 未计价 3 回合');
  const unknown = document.querySelector('[data-usage-total-row][data-key="Unknown 原名"]') as HTMLElement;
  const zero = document.querySelector('[data-usage-total-row][data-key="Zero 原名"]') as HTMLElement;
  expect(unknown).toHaveAttribute('data-unpriced-turns', '2');
  for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
    await act(() => engine.changeLanguage(locale));
    const unpriced = engine.t('usage.unpriced', { n: 2, count: 2 });
    expect(unpriced).not.toBe('usage.unpriced');
    expect(within(unknown).getByText(unpriced)).toBeInTheDocument();
    expect(within(unknown).queryByText('$0.00')).toBeNull();
    expect(within(zero).getByText('$0.00')).toBeInTheDocument();
    expect(Object.keys(overviewUsageResources[locale].translation.usage)).toEqual(
      expect.arrayContaining(['viewTotals', 'viewDays', 'viewMonths', 'totalRow', 'tableView']),
    );
  }
});

it('shows every legend agent in the default window-total table with matching totals', async () => {
  stub();
  renderPage();
  await screen.findByText('今日');
  const table = document.querySelector('[data-usage-table-view="totals"]') as HTMLElement;
  expect(table).toBeTruthy();
  const rows = Array.from(table.querySelectorAll('[data-usage-total-row]'));
  expect(rows.map((r) => r.getAttribute('data-key'))).toEqual([
    'feed_intel',
    'chronicle_agent',
    'hermes_agent',
    'g4',
    'g5',
    'g6',
    'g7',
    'g8',
  ]);
  const legend = document.querySelector('[data-chart-legend]') as HTMLElement;
  for (const key of ['feed_intel', 'chronicle_agent', 'hermes_agent']) {
    const row = table.querySelector(`[data-usage-total-row][data-key="${key}"]`)!;
    const tokens = Number(row.getAttribute('data-tokens-in')) + Number(row.getAttribute('data-tokens-out'));
    const text = legend.querySelector(`[data-legend-total="${key}"]`)!.textContent;
    expect(text).toBe(tokens >= 1000 ? `${Number((tokens / 1000).toFixed(1))}K` : String(tokens));
  }
  const other = 600 + 100 + 500 + 50 + 400 + 40 + 300 + 30 + 200 + 20;
  expect(legend.querySelector('[data-legend-total="__other__"]')!.textContent).toBe('2.2K');
  const grand = table.querySelector('[data-usage-grand-total]')!;
  const all = SERIES.reduce((sum, r) => sum + r.tokensIn + r.tokensOut, 0);
  expect(Number(grand.getAttribute('data-tokens-in')) + Number(grand.getAttribute('data-tokens-out'))).toBe(all);
  expect(other).toBe(2240);

  choose('指标', 'cost');
  await waitFor(() =>
    expect(
      Array.from(document.querySelectorAll('[data-usage-total-row]'))
        .slice(0, 2)
        .map((r) => r.getAttribute('data-key')),
    ).toEqual(['feed_intel', 'chronicle_agent']),
  );
});

it('names unpriced turns beside a partly priced cost in the legend and table', async () => {
  stub(SUMMARY, [
    row({ bucket: '2026-07-02', key: 'codex_group', costUsd: 0.5, costKnownTurns: 1, unpricedTurns: 3, turns: 4 }),
  ]);
  renderPage();
  await screen.findByText('今日');
  choose('指标', 'cost');
  const legend = document.querySelector('[data-chart-legend]') as HTMLElement;
  await waitFor(() => expect(within(legend).getByText(/^\$0\.50*，另有 3 回合未计价$/)).toBeTruthy());
  const tableRow = document.querySelector('[data-usage-total-row][data-key="codex_group"]') as HTMLElement;
  expect(within(tableRow).getAllByText(/^\$0\.50*，另有 3 回合未计价$/).length).toBeGreaterThan(0);
});
