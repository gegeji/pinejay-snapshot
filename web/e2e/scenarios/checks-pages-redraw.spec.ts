import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SHOTS = process.env.CHECKS_SHOTS_DIR;

const MODULES = {
  contractVersion: null,
  modules: [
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

const table = (rows: Array<Record<string, unknown>>) => ({ columns: [], rows });
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const finding = (id: number, state: string, group: string, text: string, rest: Record<string, unknown> = {}) => ({
  record_id: id,
  check_kind: 'suspect:screen',
  target_type: 'statement',
  target_id: String(5000 + id),
  verdict: 'fix',
  checked_at: ago(id),
  case_id: id,
  case_state: state,
  board_group: group,
  step: 'content',
  first_model: 'claude',
  fragment_id: 800 + id,
  source_check: JSON.stringify({ date: '2026-09-19', excerpt: null, content: text }),
  ...rest,
});

const FINDINGS = [
  finding(1, 'cleared', 'upheld', '星期六浇水排班，发生在甲岭社区菜园', {
    verdict: 'fine',
    review_model: 'codex',
    review_verdict: 'agree',
    source_check: JSON.stringify({
      date: '2026-09-19',
      excerpt: '星期六早上轮到我去菜园给番茄浇水',
      content: '星期六浇水排班，发生在甲岭社区菜园',
    }),
  }),
  finding(2, 'fixed', 'fixed', '示例巳觉得南瓜藤不用搭架子', {
    step: 'holder',
    review_model: 'codex',
    review_verdict: 'agree',
    note: '是示例巳说的，原来记成了示例午',
    request_id: 60,
    request_status: 'resolved',
    fixed_at: ago(3),
  }),
  finding(3, 'asked', 'with_user', '那盆薄荷是示例戌带来的', {
    verdict: 'ask',
    step: 'reference',
    review_model: 'codex',
    review_verdict: 'agree',
    note: '原话只说“他带来的”，两种可能都说得通',
    request_id: 61,
    request_status: 'asked',
    last_asked_at: ago(3),
    asked_count: 1,
  }),
  finding(4, 'review', 'system', '示例戌 2024 年加入菜园', {
    step: 'time',
    note: '原文说的是“去年”，按说话日期该是 2025 年',
  }),
  finding(5, 'failed', 'shelved', '工具棚在菜园东门旁边', {
    verdict: 'ask',
    state_reason: 'model timed out',
    note: '原话只有“东门”两个字',
  }),
];

const WAITING = [
  {
    ...FINDINGS[2],
    question: '9 月 13 日提到“他带来的那盆薄荷”，是示例戌带来的吗？',
    context: '原话“那盆薄荷是他带来的”，前一句同时提到示例戌和示例小禾。',
    request_created_at: ago(3),
  },
];

const HOME = {
  sections: [
    {
      heading: 'Summary',
      table: table([
        {
          waiting: 1,
          waiting_oldest: ago(3),
          system: 4,
          system_states: '{"review":2,"open":2}',
          fixed_30d: 5,
          fixed_today: 1,
          fixed_limit: 10,
          autofix_paused: 0,
          statements_checked: 1120,
          statements_total: 20480,
          statements_holding: 1093,
          statements_per_day: 96,
          calls_today: 37,
          calls_limit: 200,
          sampled_30d: 28,
          sample_missed_30d: 2,
        },
      ]),
    },
    {
      heading: 'Progress',
      table: table([
        {
          group: 'screen',
          covered: 1120,
          total: 20480,
          buckets: '{"cleared":962,"fixed":17,"asked":4,"open":2,"review":2}',
          last_checked_at: ago(0),
        },
        {
          group: 'entity',
          covered: 94,
          total: 94,
          buckets: '{"cleared":88,"asked":2}',
          last_checked_at: ago(6),
        },
        {
          group: 'rule',
          covered: 118,
          total: 125,
          buckets: '{"cleared":109,"fixed":3,"open":6}',
          last_checked_at: ago(0),
        },
      ]),
    },
  ],
};

const statementRow = (id: number, content: string, object: string, rest: Record<string, unknown> = {}) => ({
  id,
  fragment_id: 900 + id,
  excerpt: content,
  subject_id: 31,
  subject: '甲岭社区菜园',
  kind: 'happened',
  attribute: null,
  object_id: 40 + id,
  object: object,
  value: null,
  content,
  valid_from: '2026-09-19',
  valid_to: null,
  ended: 0,
  time_text: null,
  holder_id: 1,
  holder: '我',
  hedged: 0,
  said_at: '2026-09-19',
  rank: 'normal',
  mention_count: 1,
  retellings: [],
  ...rest,
});
const PROFILE = {
  view: 'profile',
  entity: { id: 31, display_name: '甲岭社区菜园', type: 'place' },
  names: [],
  gender: null,
  kinship: null,
  statement_count: 4,
  attributes: [
    {
      key: 'happened_at',
      label: '发生在这里',
      current: [statementRow(1, '星期六浇水排班发生在甲岭社区菜园', '星期六浇水排班')],
      history: [],
      conflict: false,
    },
    {
      key: 'plot',
      label: '认领地块',
      current: [statementRow(2, '9 月 13 日在甲岭社区菜园认领了一小块地', '我')],
      history: [],
      conflict: false,
    },
    {
      key: 'organizer',
      label: '召集人',
      current: [statementRow(3, '示例戌是甲岭社区菜园的召集人', '示例戌')],
      history: [],
      conflict: false,
    },
    {
      key: 'near',
      label: '附近',
      current: [statementRow(4, '工具棚在菜园东门旁边', '工具棚')],
      history: [],
      conflict: false,
    },
  ],
  facts: [],
  happened: [],
  views: [],
  plans: [],
  occurrences: [],
};
const entityFinding = (statement: number, state: string, group: string, rest: Record<string, unknown> = {}) =>
  finding(10 + statement, state, group, '', {
    target_id: String(statement),
    case_detail: JSON.stringify({ statements: [statement], entities: [31], proposal: null, review: null }),
    ...rest,
  });
const ENTITY_FINDINGS = [
  entityFinding(1, 'cleared', 'upheld', { verdict: 'fine', note: '原文只写“菜园”。是这个菜园，由 3 处原文推出。' }),
  entityFinding(2, 'fixed', 'fixed', { request_id: 62 }),
  entityFinding(3, 'asked', 'with_user', {
    verdict: 'ask',
    request_id: 63,
    note: '原文只说“示例戌来分种子”，是召集人还是普通成员两种可能都说得通',
  }),
  entityFinding(4, 'failed', 'shelved', { verdict: 'ask', note: '原文没说工具棚在哪，两次都没查完' }),
];
const ENTITY_CHECKS = {
  sections: [
    {
      heading: 'Counts',
      table: table([
        { state: 'upheld', n: 1 },
        { state: 'fixed', n: 1 },
        { state: 'with_user', n: 1 },
        { state: 'shelved', n: 1 },
      ]),
    },
    { heading: 'Findings', table: table(ENTITY_FINDINGS) },
    { heading: 'Findings page', table: table([{ limit: 200, offset: 0, total: 4 }]) },
  ],
};

async function mockChronicle(page: Page): Promise<void> {
  await page.route('**/api/runtime-board/modules', (route) => route.fulfill({ json: MODULES }));
  await page.route('**/api/chronicle/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let payload: unknown = table([]);
    if (path === '/api/chronicle/checks/home') payload = HOME;
    else if (path === '/api/chronicle/checks/finding-board') {
      const state = url.searchParams.get('state') ?? 'all';
      const limit = Number(url.searchParams.get('limit') ?? 20);
      const rows = state === 'all' ? FINDINGS : FINDINGS.filter((f) => f.board_group === state);
      const groups = ['with_user', 'system', 'fixed', 'upheld', 'shelved', 'stale', 'reverted'];
      payload = {
        sections: [
          { heading: 'Findings', table: table(rows.slice(0, limit)) },
          {
            heading: 'Findings page',
            table: table([
              { days: 30, state, limit, offset: 0, total: rows.length + (state === 'all' ? 9 : 0), has_more: 1 },
            ]),
          },
          {
            heading: 'Counts',
            table: table([
              { state: 'all', n: 16 },
              ...groups.map((g) => ({
                state: g,
                n: { with_user: 2, system: 4, fixed: 5, upheld: 4, shelved: 1 }[g] ?? 0,
              })),
            ]),
          },
          { heading: 'Waiting', table: table(WAITING) },
        ],
      };
    } else if (path === '/api/chronicle/profiles/31') payload = PROFILE;
    else if (path === '/api/chronicle/checks/entities/31') payload = ENTITY_CHECKS;
    await route.fulfill({ json: { ok: true, payload } });
  });
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: true });
};

for (const view of [
  { name: 'desktop-light', width: 1440, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1440, colorScheme: 'dark' },
  { name: 'narrow-light', width: 390, colorScheme: 'light' },
] as const) {
  test(`the system check home shows totals, findings by status and progress (${view.name})`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 1000 });
    await page.emulateMedia({ colorScheme: view.colorScheme });
    await mockChronicle(page);
    await page.goto('/runtime/m/chronicle/system-checks');
    await expect(page.locator('[data-checks-summary]')).toContainText('等你回答');
    await expect(page.locator('[data-checks-findings]')).toContainText('查证后成立');
    await expect(page.locator('[data-checks-progress]')).toContainText('无误 962，已自动修正 17，问你 4，处理中 4');
    await expect(page.locator('[data-checks-waiting]').getByRole('link', { name: '回答' })).toBeVisible();
    const last = page.locator('[data-checks-findings] [role="tab"][data-tab="shelved"]');
    await last.scrollIntoViewIfNeeded();
    await last.click();
    await expect(last).toHaveAttribute('aria-selected', 'true');
    await page.locator('[data-checks-findings] [role="tab"][data-tab="all"]').click();
    await expect(page.locator('[data-finding-row]')).toHaveCount(view.width < 768 ? 3 : 5);
    await shot(page, `checks-home-${view.name}`);
  });
}

const MODES = [
  { name: 'desktop-light', width: 1440, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1440, colorScheme: 'dark' },
  { name: 'narrow-light', width: 390, colorScheme: 'light' },
] as const;

for (const view of MODES) {
  test(`an entity's relations table shows one check word per statement (${view.name})`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 1000 });
    await page.emulateMedia({ colorScheme: view.colorScheme });
    await mockChronicle(page);
    await page.goto('/runtime/m/chronicle/entity/31');
    await expect(page.locator('[data-entity-checks]')).toContainText('核查情况');
    await page.locator('[data-relation-row="1"] button[aria-expanded]').click();
    await expect(page.locator('[data-check-lines]')).toContainText('片段初筛：查证后成立');
    await expect(page.locator('body')).not.toContainText('suspect:');
    await shot(page, `checks-entity-${view.name}`);
  });
}
