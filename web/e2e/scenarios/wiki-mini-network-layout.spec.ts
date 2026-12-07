import { expect, test, type Page } from '@playwright/test';

const MIN_POINT_WIDTH = 92;

const LONG = [
  '东南亚铁路贷款的偿还条件',
  '央行外汇储备的构成变化',
  '跨境支付系统与美元清算',
  '出口定价里的汇率传导',
  '债务重组谈判里的中国角色',
  '老挝电力出口与电网互联',
  '湄公河水电站的环境争议',
  '人民币国际化的边界',
  '万象到昆明的货运量',
];
const LONG_LATIN = [
  'Railway loans in Southeast Asia',
  'Foreign exchange reserves mix',
  'Cross-border payments, USD',
  'Exchange rate pass-through',
  'Debt restructuring talks WWW',
  'Laos power exports and grid',
  'Mekong dam controversy MMM',
  'Limits of RMB internationalisation',
  'Vientiane–Kunming freight',
];

function wikiPage(title: string, titles: readonly string[]) {
  const neighborhood = titles.map((name, index) => ({
    pageId: `pg_nb_${index}`,
    title: name,
    talked: index < 5 ? 2 : 1,
    level: index < 5 ? 1 : 2,
    via: index < 5 ? null : `pg_nb_${(index - 5) % 5}`,
    reason: `invented reason ${index}`,
  }));
  return {
    id: 'pg_main',
    title,
    subtitle: null,
    version: 1,
    backfilled: false,
    createdAt: '2026-11-14T08:00:00.000Z',
    updatedAt: '2026-11-20T08:00:00.000Z',
    changeCount: 0,
    sections: [
      {
        id: 'sec_lead',
        heading: null,
        version: 1,
        paragraphs: [{ id: 'blk_1', version: 1, handEdited: false, segments: [{ text: 'An invented page.' }] }],
      },
    ],
    questions: [],
    citations: [],
    allCitations: [],
    related: neighborhood
      .filter((node) => node.level === 1)
      .map((node) => ({ pageId: node.pageId, title: node.title, reason: node.reason })),
    sidebar: { talked: 1, mentions: [], neighborhood },
  };
}

async function serve(page: Page, body: ReturnType<typeof wikiPage>, theme: string) {
  await page.addInitScript((value) => localStorage.setItem('nanoclaw-theme', value), theme);
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (value: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/api/auth/session')
      return json({ configured: true, authenticated: true, username: 'demo-operator', provider: 'passkey' });
    if (path === '/api/runtime-board/modules')
      return json({
        contractVersion: null,
        modules: [
          {
            id: 'wiki',
            contributions: [
              {
                id: 'wiki.page',
                slot: 'page',
                component: 'wiki.page',
                titleKey: 'wiki.title',
                order: 90,
                route: { path: '/m/wiki', boardRoute: 'wiki' },
              },
            ],
          },
        ],
      });
    if (path === '/api/runtime-board/wiki/pages/pg_main') return json(body);
    if (path === '/api/runtime-board/wiki/pages/pg_main/suggestions') return json({ enabled: false, suggestions: [] });
    return json({ error: 'not_found' }, 404);
  });
}

const VIEWPORTS = [
  { width: 350, box: 310, mobile: true },
  { width: 360, box: 320, mobile: true },
  { width: 390, box: 350, mobile: true },
  { width: 1440, box: 400, mobile: false },
] as const;
const CASES = [
  { name: 'long Chinese titles and a long middle page', title: '老挝的债务困境与中国贷款的偿还', titles: LONG },
  { name: 'long English titles', title: 'Laos debt troubles', titles: LONG_LATIN },
] as const;

for (const viewport of VIEWPORTS) {
  for (const theme of ['light', 'dark']) {
    test.describe(`${viewport.width}px wide, ${theme}`, () => {
      test.use({
        viewport: { width: viewport.width, height: viewport.mobile ? 844 : 1000 },
        isMobile: viewport.mobile,
        hasTouch: viewport.mobile,
      });
      for (const item of CASES) {
        test(`small network with ${item.name}: ten points, none overlapping`, async ({ page }) => {
          await serve(page, wikiPage(item.title, item.titles), theme);
          await page.goto('/runtime/m/wiki?page=pg_main');
          const network = page.locator('[data-wiki-mini-network]');
          await network.scrollIntoViewIfNeeded();
          await expect(network.locator('[data-mini-point]')).toHaveCount(9);
          const measured = await network.evaluate((root) => {
            const frame = root.getBoundingClientRect();
            const centre = root.querySelector('span[class*="bg-accent-text"]')!;
            const boxes = [centre, ...root.querySelectorAll('[data-mini-point]')].map((element) => {
              const box = element.getBoundingClientRect();
              return { text: element.textContent, left: box.left, right: box.right, top: box.top, bottom: box.bottom };
            });
            return { frame: { left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom }, boxes };
          });
          expect(Math.round(measured.frame.right - measured.frame.left)).toBe(viewport.box);
          const overlaps: string[] = [];
          for (const [i, a] of measured.boxes.entries()) {
            expect(a.left).toBeGreaterThanOrEqual(measured.frame.left - 0.5);
            expect(a.right).toBeLessThanOrEqual(measured.frame.right + 0.5);
            expect(a.top).toBeGreaterThanOrEqual(measured.frame.top - 0.5);
            expect(a.bottom).toBeLessThanOrEqual(measured.frame.bottom + 0.5);
            if (i > 0) expect(a.right - a.left).toBeGreaterThanOrEqual(MIN_POINT_WIDTH - 1);
            for (const b of measured.boxes.slice(i + 1)) {
              const hit = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
              if (hit) overlaps.push(`${a.text} / ${b.text}`);
            }
          }
          expect(overlaps).toEqual([]);
        });
      }
    });
  }
}
