import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeSessionDb, getOutboundDb, initTestSessionDb } from '../../core/db/connection.js';
import {
  buildBarSvg,
  buildPieSvg,
  chartToolDefs,
  handleBarChart,
  handlePieChart,
  resetChartToolStateForTests,
  type ChartInput,
} from './charts.js';

const originalFetch = globalThis.fetch;

function installFetch(handlers: Array<(url: string, init?: RequestInit) => { status: number; body: unknown }>) {
  let call = 0;
  globalThis.fetch = mock(async (url: string | URL, requestInit?: RequestInit) => {
    const handler = handlers[call++] ?? handlers[handlers.length - 1];
    const { status, body } = handler(String(url), requestInit);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  initTestSessionDb();
  resetChartToolStateForTests();
  process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
  process.env.NANOCLAW_SESSION_ID = 'sess_test';
  process.env.NANOCLAW_AGENT_GROUP_ID = 'chronicle_agent';
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  closeSessionDb();
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
});

describe('buildPieSvg', () => {
  test('emits one slice path per datum and a <figure>-wrapped svg', () => {
    const html = buildPieSvg({
      title: 'Channel share',
      data: [
        { label: 'telegram', value: 50 },
        { label: 'discord', value: 30 },
        { label: 'imessage', value: 20 },
      ],
    });
    expect(html.startsWith('<figure')).toBe(true);
    expect(html).toContain('<svg');
    const slices = html.match(/class="chart-slice"/g) ?? [];
    expect(slices.length).toBe(3);
    expect(html).toContain('<h3');
    expect(html).toContain('Channel share');
  });

  test('legend shows value and percentage; total/scale correct', () => {
    const html = buildPieSvg({
      data: [
        { label: 'a', value: 25 },
        { label: 'b', value: 75 },
      ],
    });
    expect(html).toContain('25 (25%)');
    expect(html).toContain('75 (75%)');
  });

  test('single datum renders a full-circle path (not a degenerate arc)', () => {
    const html = buildPieSvg({ data: [{ label: 'only', value: 10 }] });
    const slices = html.match(/class="chart-slice"/g) ?? [];
    expect(slices.length).toBe(1);
    expect(html).toContain('100%');
  });

  test('escapes label text', () => {
    const html = buildPieSvg({ data: [{ label: '<script>&"x', value: 1 }] });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });

  test('uses palette tokens by default and honors explicit colors', () => {
    const html = buildPieSvg({
      data: [
        { label: 'a', value: 1 },
        { label: 'b', value: 1, color: 'var(--chart-6)' },
      ],
    });
    expect(html).toContain('fill="var(--chart-1)"');
    expect(html).toContain('fill="var(--chart-6)"');
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  test('throws on empty data', () => {
    expect(() => buildPieSvg({ data: [] })).toThrow();
  });
});

describe('buildBarSvg', () => {
  test('emits one bar rect per datum plus a baseline axis', () => {
    const html = buildBarSvg({
      title: 'Counts',
      data: [
        { label: 'a', value: 10 },
        { label: 'b', value: 20 },
        { label: 'c', value: 40 },
      ],
    });
    expect(html.startsWith('<figure')).toBe(true);
    const bars = html.match(/class="chart-bar"/g) ?? [];
    expect(bars.length).toBe(3);
    expect(html).toMatch(/<line[^>]*stroke="var\(--border/);
    expect(html).toContain('>10<');
    expect(html).toContain('>40<');
  });

  test('bar heights scale proportionally to value (max value = tallest)', () => {
    const html = buildBarSvg({
      data: [
        { label: 'a', value: 10 },
        { label: 'b', value: 20 },
        { label: 'c', value: 40 },
      ],
    });
    const heights = [...html.matchAll(/<rect class="chart-bar"[^>]*height="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(heights.length).toBe(3);
    expect(heights[0]).toBeLessThan(heights[1]);
    expect(heights[1]).toBeLessThan(heights[2]);
    expect(heights[2]).toBeCloseTo(270, 3);
    expect(heights[1]).toBeCloseTo(135, 3);
    expect(heights[0]).toBeCloseTo(67.5, 3);
  });

  test('all-zero data does not divide by zero (heights all 0)', () => {
    const html = buildBarSvg({
      data: [
        { label: 'a', value: 0 },
        { label: 'b', value: 0 },
      ],
    });
    const heights = [...html.matchAll(/<rect class="chart-bar"[^>]*height="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(heights).toEqual([0, 0]);
  });

  test('escapes category label text', () => {
    const html = buildBarSvg({ data: [{ label: '<b>&', value: 1 }] });
    expect(html).not.toContain('<b>&');
    expect(html).toContain('&lt;b&gt;');
  });
});

const pieInput: ChartInput = {
  title: 'Share',
  data: [
    { label: 'a', value: 60 },
    { label: 'b', value: 40 },
  ],
};

describe('handlePieChart', () => {
  test('POSTs a draft and emits no attachment before screenshot review', async () => {
    let createdUrl = '';
    let createBody: ChartInput & { html?: string; directionId?: string } = { data: [] };
    installFetch([
      (url, init) => {
        createdUrl = url;
        createBody = JSON.parse(String(init?.body));
        return { status: 201, body: { id: 'widget_pie', url: 'http://host:3200/widget/widget_pie' } };
      },
    ]);

    const r = await handlePieChart(pieInput);
    expect(r.isError).toBeFalsy();
    expect(createdUrl).toBe('http://host:3200/api/widgets');
    expect(JSON.stringify(r.content)).toContain('NOT published');
    expect(createBody.html).toContain('chart-slice');
    expect(createBody.html).toContain('data-nanoclaw-contract="1"');
    expect(createBody.html).toContain('data-nanoclaw-kind="chart"');
    expect(createBody.directionId).toBeUndefined();
    expect(createBody.html).toContain('data-nanoclaw-style="data-chart"');

    const rows = getOutboundDb()
      .prepare("SELECT content FROM messages_out WHERE kind = 'widget_attachment'")
      .all() as Array<{ content: string }>;
    expect(rows.length).toBe(0);
  });

  test('rejects empty data without touching the host', async () => {
    let called = false;
    installFetch([
      () => {
        called = true;
        return { status: 201, body: { id: 'x' } };
      },
    ]);
    const r = await handlePieChart({ data: [] });
    expect(r.isError).toBe(true);
    expect(called).toBe(false);
  });

  test('rejects an all-zero pie (no positive total)', async () => {
    installFetch([() => ({ status: 201, body: { id: 'x' } })]);
    const r = await handlePieChart({ data: [{ label: 'a', value: 0 }] });
    expect(r.isError).toBe(true);
  });

  test('host POST failure → isError, no attachment row', async () => {
    installFetch([() => ({ status: 500, body: { error: 'boom' } })]);
    const r = await handlePieChart(pieInput);
    expect(r.isError).toBe(true);
    const rows = getOutboundDb().prepare("SELECT content FROM messages_out WHERE kind = 'widget_attachment'").all();
    expect(rows.length).toBe(0);
  });
});

describe('handleBarChart', () => {
  test('creates a bar-chart draft without emitting an attachment', async () => {
    installFetch([() => ({ status: 201, body: { id: 'widget_bar', url: 'http://host:3200/widget/widget_bar' } })]);
    const r = await handleBarChart({
      title: 'Counts',
      data: [
        { label: 'a', value: 1 },
        { label: 'b', value: 2 },
      ],
    });
    expect(r.isError).toBeFalsy();
    const rows = getOutboundDb()
      .prepare("SELECT content FROM messages_out WHERE kind = 'widget_attachment'")
      .all() as Array<{ content: string }>;
    expect(rows.length).toBe(0);
  });

  test('rejects negative values', async () => {
    let called = false;
    installFetch([
      () => {
        called = true;
        return { status: 201, body: { id: 'x' } };
      },
    ]);
    const r = await handleBarChart({ data: [{ label: 'a', value: -5 }] });
    expect(r.isError).toBe(true);
    expect(called).toBe(false);
  });

  test.each(['#123456', 'var(--chart-1, #0f766e)', 'red', 'rgb(1, 2, 3)', 'var(--not-a-token)'])(
    'rejects a color that is not a theme token without touching the host: %s',
    async (color) => {
      let called = false;
      installFetch([
        () => {
          called = true;
          return { status: 201, body: { id: 'x' } };
        },
      ]);
      const r = await handleBarChart({ data: [{ label: 'a', value: 1, color }] });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain('var(--chart-3)');
      expect(called).toBe(false);
    },
  );

  test('pie/bar schemas require a gallery caption description', () => {
    for (const def of chartToolDefs) {
      const required = (def.tool.inputSchema as { required?: string[] }).required ?? [];
      expect(required).toContain('description');
      expect(required).toContain('data');
    }
  });
});
