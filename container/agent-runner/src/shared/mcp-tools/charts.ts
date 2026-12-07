import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

import { registerModuleTools } from './server.js';
import { defineTool, err, ok } from './types.js';
import { createWidget, widgetBaseUrl } from './widget-client.js';
import { wrapWidgetContractHtml } from './widget-contract.js';

const chartDatum = z.object({
  label: z.string(),
  value: z.number(),
  color: z
    .string()
    .optional()
    .describe(
      'optional theme token such as var(--chart-3) (chart-1..7, chart-other, primary, foreground, muted-foreground, destructive); literal colors are rejected; defaults to the theme palette',
    ),
});

const chartInput = z.object({
  title: z.string().max(200).optional(),
  description: z
    .string()
    .max(1000)
    .describe('Caption shown in the widget history gallery (not in chat). One sentence on what this shows.'),
  data: z.array(chartDatum).min(1),
});

export type ChartDatum = z.infer<typeof chartDatum>;

export type ChartInput = Omit<z.infer<typeof chartInput>, 'description'> & { description?: string };

export function resetChartToolStateForTests(): void {}

const VIEW_W = 900;

const PALETTE: ReadonlyArray<string> = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
];

export const CHART_COLOR_TOKENS: ReadonlyArray<string> = [
  ...[1, 2, 3, 4, 5, 6, 7].map((n) => `chart-${n}`),
  'chart-other',
  'primary',
  'foreground',
  'muted-foreground',
  'destructive',
];
const CHART_COLOR = new RegExp(`^var\\(--(?:${CHART_COLOR_TOKENS.join('|')})\\)$`);

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function n2(x: number): string {
  return String(Math.round(x * 100) / 100);
}

function fmtValue(x: number): string {
  return Number.isInteger(x) ? String(x) : String(Math.round(x * 100) / 100);
}

function truncate(label: string, max: number): string {
  if (label.length <= max) return label;
  if (max <= 1) return label.slice(0, max);
  return `${label.slice(0, max - 1)}…`;
}

function fillFor(datum: ChartDatum, i: number): string {
  const custom = datum.color?.trim();
  if (custom) return custom;
  return PALETTE[i % PALETTE.length];
}

function polar(cx: number, cy: number, r: number, angleDeg: number): { x: number; y: number } {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

export function buildPieSvg(input: ChartInput): string {
  const data = input.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('buildPieSvg requires non-empty data');
  }
  const total = data.reduce((s, d) => s + (d.value > 0 ? d.value : 0), 0);

  const cx = 230;
  const cy = 180;
  const r = 150;
  const rows = data.length;
  const height = Math.max(360, 60 + rows * 26);

  const slices: string[] = [];
  const legend: string[] = [];

  const legendBlockH = rows * 26;
  const legendTop = Math.max(30, cy - legendBlockH / 2);
  const legendX = 480;

  let cumulative = 0;
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    const value = d.value > 0 ? d.value : 0;
    const fraction = total > 0 ? value / total : 0;
    const fill = fillFor(d, i);

    // Slice path. A single full slice (or fraction≈1) can't be an SVG arc with
    // start==end (it would render nothing), so emit a two-arc full circle —
    // still a single <path class="chart-slice"> so the element count == data.length.
    let pathD: string;
    if (fraction >= 0.999999) {
      pathD = `M ${n2(cx)} ${n2(cy - r)} A ${r} ${r} 0 1 1 ${n2(cx)} ${n2(cy + r)} A ${r} ${r} 0 1 1 ${n2(cx)} ${n2(cy - r)} Z`;
    } else {
      const startAngle = cumulative * 360;
      const endAngle = (cumulative + fraction) * 360;
      const p1 = polar(cx, cy, r, startAngle);
      const p2 = polar(cx, cy, r, endAngle);
      const largeArc = endAngle - startAngle > 180 ? 1 : 0;
      pathD = `M ${n2(cx)} ${n2(cy)} L ${n2(p1.x)} ${n2(p1.y)} A ${r} ${r} 0 ${largeArc} 1 ${n2(p2.x)} ${n2(p2.y)} Z`;
    }
    cumulative += fraction;

    slices.push(`<path class="chart-slice" d="${pathD}" fill="${fill}" stroke="var(--background)" stroke-width="2"/>`);

    const ly = legendTop + i * 26;
    const pct = Math.round(fraction * 100);
    const labelText = esc(`${truncate(d.label, 26)} — ${fmtValue(d.value)} (${pct}%)`);
    legend.push(
      `<rect class="chart-legend-swatch" x="${legendX}" y="${n2(ly)}" width="14" height="14" rx="3" fill="${fill}"/>`,
    );
    legend.push(
      `<text x="${legendX + 22}" y="${n2(ly + 11)}" font-size="13" fill="var(--foreground)">${labelText}</text>`,
    );
  }

  const aria = esc(input.title ?? 'pie chart');
  const svg =
    `<svg width="100%" viewBox="0 0 ${VIEW_W} ${height}" role="img" aria-label="${aria}" ` +
    `style="font-family:var(--font-sans)">` +
    slices.join('') +
    legend.join('') +
    `</svg>`;

  return wrapFigure(input, svg);
}

export function buildBarSvg(input: ChartInput): string {
  const data = input.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('buildBarSvg requires non-empty data');
  }

  const height = 360;
  const plotTop = 30;
  const baseline = 300;
  const plotLeft = 56;
  const plotRight = VIEW_W - 32;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = baseline - plotTop;

  const n = data.length;
  const slot = plotWidth / n;
  const barWidth = Math.min(slot * 0.6, 90);
  const maxVal = Math.max(1, ...data.map((d) => (d.value > 0 ? d.value : 0)));
  const labelMaxChars = Math.max(3, Math.floor(slot / 7));

  const parts: string[] = [];

  for (let i = 0; i < n; i++) {
    const d = data[i];
    const value = d.value > 0 ? d.value : 0;
    const h = (value / maxVal) * plotHeight;
    const x = plotLeft + i * slot + (slot - barWidth) / 2;
    const y = baseline - h;
    const cxBar = x + barWidth / 2;
    const fill = fillFor(d, i);

    parts.push(
      `<rect class="chart-bar" x="${n2(x)}" y="${n2(y)}" width="${n2(barWidth)}" height="${n2(h)}" rx="4" fill="${fill}"/>`,
    );
    parts.push(
      `<text x="${n2(cxBar)}" y="${n2(y - 6)}" text-anchor="middle" font-size="12" fill="var(--foreground)">${esc(fmtValue(d.value))}</text>`,
    );
    parts.push(
      `<text x="${n2(cxBar)}" y="${n2(baseline + 20)}" text-anchor="middle" font-size="12" fill="var(--muted-foreground)">${esc(truncate(d.label, labelMaxChars))}</text>`,
    );
  }

  const axis = `<line x1="${plotLeft}" y1="${baseline}" x2="${plotRight}" y2="${baseline}" stroke="var(--border)" stroke-width="1"/>`;

  const aria = esc(input.title ?? 'bar chart');
  const svg =
    `<svg width="100%" viewBox="0 0 ${VIEW_W} ${height}" role="img" aria-label="${aria}" ` +
    `style="font-family:var(--font-sans)">` +
    parts.join('') +
    axis +
    `</svg>`;

  return wrapFigure(input, svg);
}

function wrapFigure(input: ChartInput, svg: string): string {
  const head: string[] = [];
  if (input.title && input.title.trim()) {
    head.push(`<h3 style="margin:0 0 4px">${esc(input.title.trim())}</h3>`);
  }
  if (input.description && input.description.trim()) {
    head.push(
      `<p style="margin:0 0 12px;font-size:12px;color:var(--muted-foreground)">${esc(input.description.trim())}</p>`,
    );
  }
  return `<figure style="margin:0">${head.join('')}${svg}</figure>`;
}

function validateChartInput(input: ChartInput, opts: { requirePositiveTotal: boolean }): string | null {
  if (!input || !Array.isArray(input.data) || input.data.length === 0) {
    return 'data must be a non-empty array of {label, value}';
  }
  let total = 0;
  for (const d of input.data) {
    if (!d || typeof d.label !== 'string') {
      return 'each datum must have a string label';
    }
    if (typeof d.value !== 'number' || !Number.isFinite(d.value)) {
      return `value for "${d.label}" must be a finite number`;
    }
    if (d.value < 0) {
      return `value for "${d.label}" must be non-negative`;
    }
    if (d.color !== undefined && (typeof d.color !== 'string' || !CHART_COLOR.test(d.color.trim()))) {
      return `color for "${d.label}" must be a theme token such as var(--chart-3), one of ${CHART_COLOR_TOKENS.map((t) => `var(--${t})`).join(', ')}; omit it for the default palette. Literal colors are rejected by the Host theme check.`;
    }
    total += d.value;
  }
  if (opts.requirePositiveTotal && total <= 0) {
    return 'pie chart needs at least one positive value';
  }
  return null;
}

async function createChartDraft(html: string, input: ChartInput): Promise<CallToolResult> {
  const base = widgetBaseUrl();
  const agentGroupId = process.env.NANOCLAW_AGENT_GROUP_ID;
  const sessionId = process.env.NANOCLAW_SESSION_ID;
  if (!agentGroupId) return err('NANOCLAW_AGENT_GROUP_ID not set');

  try {
    const created = await createWidget(base, agentGroupId, sessionId, {
      title: input.title,
      description: input.description,
      html: wrapWidgetContractHtml(html, 'chart'),
    });
    if ('error' in created) return err(created.error);
    return ok(
      `Widget ${created.id} chart draft ready at ${base}/widget/${created.id}. It is NOT published. ` +
        `Inspect and revise it if useful, then call request_independent_widget_review and publish_reviewed_widget.`,
    );
  } catch (e) {
    return err(`host widget service unreachable: ${(e as Error).message}`);
  }
}

export async function handlePieChart(input: ChartInput): Promise<CallToolResult> {
  const invalid = validateChartInput(input, { requirePositiveTotal: true });
  if (invalid) return err(invalid);
  return createChartDraft(buildPieSvg(input), input);
}

export async function handleBarChart(input: ChartInput): Promise<CallToolResult> {
  const invalid = validateChartInput(input, { requirePositiveTotal: false });
  if (invalid) return err(invalid);
  return createChartDraft(buildBarSvg(input), input);
}

const pieChartTool = defineTool({
  name: 'pieChart',
  description: `Render a pie chart from STRUCTURED data (not hand-written HTML).
Lower-token path for a standard pie/share breakdown — pass the slices and the
host builds a self-contained, theme-matched inline-SVG draft. You MUST inspect
its screenshot, justify design/information accuracy/aesthetics, and publish it
through publish_reviewed_widget before it can be delivered.

Use this (instead of widgetRenderer HTML) whenever a plain pie chart fits: part-
to-whole splits, category shares, distribution by percentage. Values must be
non-negative. For trends, multi-series, axes, or any custom layout, fall back to
widgetRenderer.

ALWAYS pass a 'description' — one sentence naming what the chart shows. It is
the caption in the history gallery (not shown in chat); without it past charts
are unidentifiable.`,
  input: chartInput,
  handler: handlePieChart,
});

const barChartTool = defineTool({
  name: 'barChart',
  description: `Render a bar chart from STRUCTURED data (not hand-written HTML).
Lower-token path for a standard categorical bar chart — pass the bars and the
host builds a self-contained, theme-matched inline-SVG draft. You MUST inspect
its screenshot, justify design/information accuracy/aesthetics, and publish it
through publish_reviewed_widget before it can be delivered.

Use this (instead of widgetRenderer HTML) whenever simple category-vs-value bars
fit: counts, comparisons, rankings. Values must be non-negative. For time series,
stacked/grouped series, dual axes, or any custom layout, fall back to
widgetRenderer.

ALWAYS pass a 'description' — one sentence naming what the chart shows. It is
the caption in the history gallery (not shown in chat); without it past charts
are unidentifiable.`,
  input: chartInput,
  handler: handleBarChart,
});

registerModuleTools('charts', 'widget', [pieChartTool, barChartTool]);

export const chartToolDefs = [pieChartTool, barChartTool];
