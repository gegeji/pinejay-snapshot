import { expect, test, type Page } from '@playwright/test';

const SHOTS = process.env.PINEJAY_E2E_SCREENSHOT_DIR;

const WIKI_PAGE = {
  id: 'pg_starter',
  title: '天然酵种的喂养比例',
  subtitle: 'sourdough starter',
  version: 3,
  backfilled: false,
  createdAt: '2026-08-15T08:00:00.000Z',
  updatedAt: '2026-08-29T08:00:00.000Z',
  changeCount: 2,
  sections: [
    {
      id: 'sec_lead',
      heading: null,
      version: 1,
      paragraphs: [
        {
          id: 'blk_1',
          version: 1,
          handEdited: false,
          segments: [{ text: '天然酵种靠定期喂面粉与清水保持活性，喂养比例决定它多久能涨到最高点。' }],
        },
      ],
    },
  ],
  questions: [],
  citations: [],
  allCitations: [],
  related: [
    { pageId: 'pg_crumb', title: '面包组织的气孔', reason: '同样要看发酵时间' },
    { pageId: 'pg_flour', title: '面粉的吸水量', reason: '喂养用的面粉会影响酵种' },
  ],
  sidebar: {
    talked: 2,
    mentions: [],
    neighborhood: [
      { pageId: 'pg_crumb', title: '面包组织的气孔', talked: 2, level: 1, via: null, reason: '同样要看发酵时间' },
      { pageId: 'pg_flour', title: '面粉的吸水量', talked: 1, level: 1, via: null, reason: '喂养用的面粉会影响酵种' },
    ],
    entities: [
      {
        entityId: 41,
        kind: 'entity',
        type: 'person',
        name: '示例烘焙老师',
        note: '建议先按一比一比一喂养，稳定后再调',
      },
      {
        entityId: 77,
        kind: 'occurrence',
        type: 'occurrence',
        name: '烘焙课试做乡村面包（2026-08-22）',
        note: '在这次课上定了先练整形',
      },
    ],
  },
};

const PROFILE = {
  view: 'profile',
  entity: {
    id: 41,
    display_name: '示例烘焙老师',
    type: 'person',
    first_said_at: '2026-02-07',
    last_said_at: '2026-08-29',
  },
  names: [],
  gender: null,
  kinship: null,
  statement_count: 3,
  attributes: [],
  incoming: [],
  facts: [],
  happened: [],
  views: [],
  plans: [],
  mentioned_in: [],
  occurrences: [],
  counts: { fact: 0, happened: 0, view: 0, plan: 0, mentioned_in: 0, occurrences: 1 },
};

const TOPICS = [
  {
    pageId: 'pg_starter',
    title: '天然酵种的喂养比例',
    note: '建议先按一比一比一喂养，稳定后再调',
    updatedAt: '2026-08-29T08:00:00.000Z',
  },
  {
    pageId: 'pg_crumb',
    title: '面包组织的气孔',
    note: '在课上讲过冷藏发酵对气孔的影响',
    updatedAt: '2026-08-27T08:00:00.000Z',
  },
  {
    pageId: 'pg_shape',
    title: '面团整形的手法',
    note: '推荐了先练圆形再练长条',
    updatedAt: '2026-08-11T08:00:00.000Z',
  },
];

const HANDOFFS = {
  mode: 'review',
  held: 2,
  rows: [
    {
      sourceKey: 'lody:xs_1:0',
      status: 'held',
      sourceVerified: true,
      origin: 'external',
      sourceLabel: '酵种喂养讨论',
      saidAt: '2026-08-29T08:00:00.000Z',
      text: '示例烘焙老师说这几天先别加全麦粉了，改用普通面粉，等酵种稳定一点。',
      note: '讲到老师对面粉选择的意见',
      fragmentId: null,
    },
    {
      sourceKey: 'wiki:sess_1:1:5',
      status: 'held',
      sourceVerified: false,
      origin: 'backfill',
      sourceLabel: '烤箱话题',
      saidAt: '2026-08-27T08:00:00.000Z',
      text: '示例同学家的烤箱温度偏高，配方得按他的炉子调一下。',
      note: '讲到同学家烤箱的温度',
      fragmentId: null,
    },
    {
      sourceKey: 'lody:xs_2:3',
      status: 'written',
      sourceVerified: true,
      origin: 'external',
      sourceLabel: '酵种喂养讨论',
      saidAt: '2026-08-22T08:00:00.000Z',
      text: '上次烤的那个面包塌了，老师说是发酵过头了。',
      note: '讲到一次烘烤失败',
      fragmentId: 3907,
    },
  ],
};

const MODULES = {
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
    {
      id: 'chronicle',
      contributions: [
        {
          id: 'chronicle.page',
          slot: 'page',
          component: 'chronicle.page',
          titleKey: 'shell.nav.chronicle',
          order: 40,
          route: { path: '/m/chronicle', boardRoute: 'chronicle reads', subtree: true },
        },
      ],
    },
  ],
};

async function serve(page: Page, theme: string) {
  await page.addInitScript((value) => localStorage.setItem('nanoclaw-theme', value), theme);
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (value: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    const chronicle = (payload: unknown) => json({ ok: true, payload });
    if (path === '/api/auth/session')
      return json({ configured: true, authenticated: true, username: 'demo-operator', provider: 'passkey' });
    if (path === '/api/runtime-board/modules') return json(MODULES);
    if (path === '/api/runtime-board/wiki/pages/pg_starter') return json(WIKI_PAGE);
    if (path === '/api/runtime-board/wiki/pages/pg_starter/suggestions')
      return json({ enabled: false, suggestions: [] });
    if (path === '/api/runtime-board/wiki/external/tokens')
      return json({
        tokens: [
          {
            id: 'tok_1',
            caller: 'lody',
            label: 'Lody',
            createdBy: 'demo-operator',
            createdAt: '2026-08-29T08:30:00.000Z',
            revokedAt: null,
            lastUsedAt: '2026-08-29T08:41:00.000Z',
          },
        ],
      });
    if (path === '/api/runtime-board/wiki/external/ingests') return json({ ingests: [] });
    if (path === '/api/runtime-board/wiki/chronicle-handoffs') return json(HANDOFFS);
    if (path === '/api/chronicle/wiki-topics/41') return chronicle({ topics: TOPICS });
    if (path === '/api/chronicle/profiles/41') return chronicle(PROFILE);
    if (path.includes('/sections/occurrences'))
      return chronicle({
        view: 'profile-section',
        section: 'occurrences',
        rows: [{ id: 77, title: '烘焙课试做乡村面包', date: '2026-08-22', statements: 3 }],
        total: 1,
        limit: 10,
        offset: 0,
        has_more: false,
      });
    if (path.includes('/checks/entities/')) return chronicle({ entity_id: 41, sections: [] });
    if (path.includes('/clarification-requests')) return chronicle({ columns: [], rows: [] });
    if (path.includes('/statement-timeline'))
      return chronicle({
        view: 'timeline',
        range: { from: null, to: null },
        occurrences: [],
        periods: [],
        unfiled: [],
        truncated: false,
      });
    return json({ error: 'not_found' }, 404);
  });
}

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

for (const setup of [
  { name: 'light-desktop', theme: 'light', viewport: { width: 1440, height: 1000 }, mobile: false },
  { name: 'dark-narrow', theme: 'dark', viewport: { width: 390, height: 844 }, mobile: true },
] as const) {
  test.describe(setup.name, () => {
    test.use({ viewport: setup.viewport, isMobile: setup.mobile, hasTouch: setup.mobile });

    test('the reading page names the people and events under the related topics', async ({ page }) => {
      await serve(page, setup.theme);
      await page.goto('/runtime/m/wiki?page=pg_starter');
      const block = page.locator('[data-wiki-side="entities"]');
      await expect(block.getByText('相关的人和事')).toBeVisible();
      await expect(block.getByRole('link', { name: '示例烘焙老师' })).toHaveAttribute(
        'href',
        /\/m\/chronicle\/entity\/41$/,
      );
      await expect(block.getByText('发生的事')).toBeVisible();
      const related = await page.locator('[data-wiki-side="related"]').boundingBox();
      const entities = await block.boundingBox();
      expect(entities!.y).toBeGreaterThan(related!.y);
      await block.scrollIntoViewIfNeeded();
      await shot(page, `wiki-entities-${setup.name}`);
    });

    test('an entity page lists the topics it came up in under its events', async ({ page }) => {
      await serve(page, setup.theme);
      await page.goto('/runtime/m/chronicle/entity/41');
      const section = page.locator('[data-wiki-topics]');
      await expect(section.getByText('谈到过的主题')).toBeVisible();
      await expect(section.getByRole('link', { name: '天然酵种的喂养比例' })).toHaveAttribute(
        'href',
        /\/m\/wiki\?page=pg_starter$/,
      );
      await expect(section.getByText(setup.mobile ? '08-29' : '2026-08-29')).toBeVisible();
      await section.scrollIntoViewIfNeeded();
      await shot(page, `chronicle-topics-${setup.name}`);
    });

    test('the Lody settings page lists the turns handed to Chronicle', async ({ page }) => {
      await serve(page, setup.theme);
      await page.goto('/runtime/m/wiki?view=lody');
      const section = page.locator('[data-lody-handoffs]');
      await expect(section.getByText('待检查 2')).toBeVisible();
      await expect(section.getByText('来源未核对')).toBeVisible();
      await expect(section.getByRole('link', { name: '片段 #3907' })).toBeVisible();
      await expect(section.getByRole('button', { name: '全部放行' })).toBeEnabled();
      await section.scrollIntoViewIfNeeded();
      await shot(page, `lody-handoffs-${setup.name}`);
    });
  });
}
