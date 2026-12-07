import BetterSqlite3 from 'better-sqlite3';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { buildSampleTrail } from './__fixtures__/review-trail-sample.js';
import type { RuledDesignCase } from './db.js';
import { buildRenderPage } from './render-page.js';
import { buildReviewTrail, type ReviewTrail } from './review-trail.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

const RULED: RuledDesignCase = {
  designCase: {
    conclusion: '价格上限压在均衡价以下时，差额就是短缺。',
    boldMove: { plain: false, what: '短缺画成一段', where: '上限价那条线上', why: '结论成为一段距离', risk: '' },
    requests: [],
    sketchHtml: '<div style="width:400px;height:200px;border:1px solid #A1A1AA"></div>',
    sketchNote: '框内是大胆的一笔。',
  },
  rulings: {
    conclusion: { approved: true, reply: '结论是一句判断。' },
    boldMove: { approved: true, reply: '唯一上色。' },
    requests: [],
  },
  ruledBy: { route: 'codex-oauth', model: 'gpt-6.1-sol' },
  submittedAt: Date.UTC(2026, 9, 29, 5, 40),
  ruledAt: Date.UTC(2026, 9, 29, 5, 44),
};

type Rgb = [number, number, number];

const PAINTED_GROUND = `(selector) => {
  const parse = (text) => {
    let m = /^rgba?\\(([\\d.]+), ([\\d.]+), ([\\d.]+)(?:, ([\\d.]+))?\\)$/.exec(text);
    if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    m = /^color\\(srgb ([\\d.e-]+) ([\\d.e-]+) ([\\d.e-]+)(?: \\/ ([\\d.e-]+))?\\)$/.exec(text);
    if (m) return [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : Number(m[4])];
    throw new Error('unparsed background color ' + text);
  };
  const layers = [];
  for (let el = document.querySelector(selector); el; el = el.parentElement) {
    const layer = parse(getComputedStyle(el).backgroundColor);
    layers.push(layer);
    if (layer[3] === 1) break;
  }
  let out = [255, 255, 255];
  for (const [r, g, b, a] of layers.reverse()) out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)];
  return out.map(Math.round);
}`;

function paintedGround(page: Page, selector: string): Promise<Rgb> {
  return page.evaluate<Rgb>(`(${PAINTED_GROUND})(${JSON.stringify(selector)})`);
}

async function tokenColor(page: Page, token: string): Promise<Rgb> {
  await page.evaluate(
    `(() => { const probe = document.createElement('div'); probe.id = 'token-probe';` +
      ` probe.style.background = 'var(${token})'; document.body.append(probe); })()`,
  );
  try {
    return await paintedGround(page, '#token-probe');
  } finally {
    await page.evaluate(`document.getElementById('token-probe').remove()`);
  }
}

const gap = (a: Rgb, b: Rgb) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));
const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const DISTINCT = 10;
const INSET = 6;

const BROWSER_LAUNCH_MS = 30_000;

describe('review record grounds as painted', () => {
  let browser: Browser | null = null;
  let html: string;

  beforeAll(async () => {
    const db = new BetterSqlite3(migratedCentralDbImage());
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = Date.UTC(2026, 9, 29, 5, 47);
    vi.setSystemTime(now);
    let trail: ReviewTrail;
    try {
      trail = buildReviewTrail(
        db,
        buildSampleTrail(db, (ms) => vi.setSystemTime((now += ms))),
      );
    } finally {
      vi.useRealTimers();
    }
    html = buildRenderPage(
      {
        id: 'widget_grounds',
        title: 'Grounds',
        html: '<p>complete</p>',
        isStreaming: false,
        theme: 'light',
        reviewRecord: {
          style: { styleSetId: 'journal', variantId: 'two-stacked', category: 'function-relation', drawId: 'style_x' },
          designCase: RULED,
          kind: 'infographic',
          sampleUrl: '/widget/style-sets/journal?variant=two-stacked',
          sketchUrl: '/widget/style-sketches/style_x',
          trail,
        },
      },
      'standard',
    );
    try {
      browser = await chromium.launch({ headless: true, timeout: BROWSER_LAUNCH_MS });
    } catch (error) {
      if (!String(error).includes("Executable doesn't exist")) throw error;
    }
  }, BROWSER_LAUNCH_MS + 15_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function open(theme: 'light' | 'dark', width: number, skip: () => void): Promise<Page> {
    if (!browser) skip();
    const page = await browser!.newPage({ viewport: { width, height: 1000 } });
    await page.route('**/*', (route) => route.abort());
    await page.setContent(html, { waitUntil: 'domcontentloaded' });
    await page.evaluate(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
    return page;
  }

  const SKETCH_GROUND = { light: '--panel-bg-hover', dark: '--panel-border' } as const;

  for (const theme of ['light', 'dark'] as const) {
    test(`${theme}: the design case sketch sits on its own ground at its drawn size`, async ({ skip }) => {
      for (const width of [1470, 390]) {
        const page = await open(theme, width, skip);
        try {
          const thumb = await paintedGround(page, '.wr-sketch-thumb');
          const card = await paintedGround(page, '.wr-card');
          expect(thumb, `${width}px: sketch ground`).toEqual(await tokenColor(page, SKETCH_GROUND[theme]));
          expect(gap(thumb, card), `${width}px: sketch ${thumb} vs card ${card}`).toBeGreaterThanOrEqual(INSET);
          if (theme === 'dark') expect(luminance(thumb)).toBeGreaterThan(luminance(card));
          else expect(luminance(thumb)).toBeLessThan(luminance(card));
          const box = await page.locator('.wr-sketch-thumb').boundingBox();
          expect([box?.width, box?.height]).toEqual([200, 124]);
          expect(
            await page.evaluate<string>("getComputedStyle(document.querySelector('.wr-sketch-thumb')).borderRadius"),
          ).toBe('10px');
        } finally {
          await page.close();
        }
      }
    });

    test(`${theme}: hovered and selected rows of the by-item list differ by ground`, async ({ skip }) => {
      const page = await open(theme, 1470, skip);
      try {
        const rows = page.locator('.wr-index-row');
        await rows.nth(0).click();
        await expect.poll(() => rows.nth(0).getAttribute('aria-pressed')).toBe('true');
        await page.mouse.move(0, 0);
        const list = await paintedGround(page, '.wr-index-list');
        const selected = await paintedGround(page, '.wr-index-row[aria-pressed="true"]');
        await rows.nth(1).hover();
        const hovered = await paintedGround(page, '.wr-index-row:hover');
        const colors = `list ${list}, hovered ${hovered}, selected ${selected}`;
        expect(gap(hovered, selected), colors).toBeGreaterThanOrEqual(DISTINCT);
        expect(gap(hovered, list), colors).toBeGreaterThanOrEqual(DISTINCT);
        expect(gap(selected, list), colors).toBeGreaterThanOrEqual(DISTINCT);
      } finally {
        await page.close();
      }
    });
  }
});
