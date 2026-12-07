import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SHOTS = process.env.TREE_SHOTS_DIR;

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

type Stage = 'triage' | 'deferred' | 'todo' | 'review' | 'mergeable' | 'follow-up' | 'done' | 'withdrawn';
const STATUS: Record<Stage, string> = {
  triage: 'proposed',
  deferred: 'deferred',
  todo: 'ready',
  review: 'awaiting-verification',
  mergeable: 'awaiting-integration',
  'follow-up': 'follow-up',
  done: 'done',
  withdrawn: 'withdrawn',
};

function entry(id: string, title: string, stage: Stage, extra: Record<string, unknown> = {}) {
  return {
    id,
    title,
    kind: 'feature',
    status: STATUS[stage],
    module: '智能体',
    impact: '示例影响',
    priority: 0,
    createdAt: ago(200),
    updatedAt: ago(30),
    stage,
    ...extra,
  };
}

const ML = 'DEV-00000005';
const SOUL = 'DEV-00000006';
const CHECKS = 'DEV-00000007';
const ENTRIES = [
  entry(ML, '智能体与对话重做', 'todo', { kind: 'mainline', updatedAt: ago(1) }),
  entry('DEV-00000008', '侧栏按活跃程度分组，「更早」默认折叠', 'todo', {
    parent: ML,
    mainline: ML,
    priority: 1,
    flags: ['running'],
    updatedAt: ago(2),
  }),
  entry(SOUL, 'Soul 后台运行表加判断列', 'todo', { parent: ML, mainline: ML, updatedAt: ago(5) }),
  entry('DEV-00000009', '判断原因写进运行记录', 'todo', {
    parent: SOUL,
    mainline: ML,
    module: 'Soul',
    updatedAt: ago(20),
  }),
  entry('DEV-00000010', '运行表按叫醒原因筛选', 'review', {
    parent: SOUL,
    mainline: ML,
    module: 'Soul',
    flags: ['sent-back'],
    sentBack: 1,
    updatedAt: ago(22),
  }),
  entry('DEV-00000011', '运行表加费用列', 'withdrawn', { parent: SOUL, mainline: ML, module: 'Soul' }),
  entry('DEV-00000012', '信息栏记住开关状态', 'done', { parent: ML, mainline: ML }),
  entry('DEV-00000013', '对话页头去掉运行事件开关', 'done', { parent: ML, mainline: ML }),
  entry('DEV-00000014', '后台运行表接口', 'follow-up', {
    parent: ML,
    mainline: ML,
    priority: 2,
    flags: ['merged-unverified'],
  }),
  entry('DEV-00000015', '旧 sessions 地址跳转', 'withdrawn', { parent: ML, mainline: ML }),
  entry(CHECKS, '史库核查', 'todo', { kind: 'mainline', module: '史库', updatedAt: ago(50) }),
  entry('DEV-00000016', '核对请求详情改成单选回答', 'todo', {
    parent: CHECKS,
    mainline: CHECKS,
    module: '史库',
    updatedAt: ago(4),
  }),
  ...Array.from({ length: 7 }, (_, index) =>
    entry(`DEV-c0${index}d0000`, `史库核查已完成 ${index + 1}`, 'done', {
      parent: CHECKS,
      mainline: CHECKS,
      module: '史库',
    }),
  ),
  entry('DEV-00000017', '重复人物合并预览', 'mergeable', { parent: CHECKS, mainline: CHECKS, module: '史库' }),
  entry('DEV-00000018', '中国天气地点缺少经纬度时，备用来源要等主源失效才暴露', 'todo', {
    kind: 'bug',
    module: '天气推送',
    flags: ['expired'],
    updatedAt: ago(250),
  }),
  entry('DEV-00000019', '天气来源失败事件缺少状态码和耗时，旧错误掩盖新错误', 'todo', {
    kind: 'bug',
    module: '天气推送',
    parent: 'DEV-00000018',
    updatedAt: ago(270),
  }),
];

function groupRow(id: string) {
  const listed = ENTRIES.find((candidate) => candidate.id === id)!;
  return {
    id,
    title: listed.title,
    kind: listed.kind,
    status: listed.status,
    stage: listed.stage,
    module: listed.module,
    impact: listed.impact,
    moduleKey: null,
    affectsSystem: false,
    verdict: null,
    duplicateOf: null,
    candidate: false,
    pause: null,
    waits: [],
    createdAt: listed.createdAt,
    ageDays: 8,
  };
}

const GROUPED = {
  mainlines: [
    {
      kind: 'mainline',
      id: ML,
      title: '智能体与对话重做',
      rank: 1,
      progress: 'in-progress',
      next: null,
      rows: [
        groupRow('DEV-00000008'),
        groupRow(SOUL),
        groupRow('DEV-00000009'),
        groupRow('DEV-00000010'),
        groupRow('DEV-00000014'),
      ],
    },
    {
      kind: 'mainline',
      id: CHECKS,
      title: '史库核查',
      rank: 2,
      progress: 'in-progress',
      next: null,
      rows: [groupRow('DEV-00000016'), groupRow('DEV-00000017')],
    },
  ],
  modules: [
    {
      kind: 'module',
      moduleKey: null,
      oldestDays: 8,
      roots: ['DEV-00000018'],
      rows: [groupRow('DEV-00000018'), groupRow('DEV-00000019')],
    },
  ],
  total: 9,
};

function detailOf(id: string) {
  const listed = ENTRIES.find((candidate) => candidate.id === id)!;
  return {
    item: {
      ...listed,
      purpose: 'Soul 每次没发消息都能在面板上看到原因。',
      impact: '示例影响',
      description: '示例描述',
      acceptance: [{ id: 'c1', text: '可以用', check: 'code', state: 'open' }],
      dependencies: [],
      sources: [],
      authorizedBy: '示例授权',
      reason: null,
      testPaths: [],
      revision: null,
      integratedRevision: null,
    },
    executions: [],
    history: [],
    stage: { stage: listed.stage, flags: [], sentBack: 0 },
  };
}

async function mockDevelopment(page: Page) {
  const posted: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({ json: { configured: true, authenticated: true, provider: 'passkey', username: 'Owner' } }),
  );
  await page.route('**/api/runtime-board/development**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') {
      posted.push({ path, body: route.request().postDataJSON() });
      return route.fulfill({ json: { item: detailOf(SOUL).item } });
    }
    if (path === '/api/runtime-board/development') return route.fulfill({ json: ENTRIES });
    if (path === '/api/runtime-board/development/groups') return route.fulfill({ json: GROUPED });
    const detail = /^\/api\/runtime-board\/development\/([^/]+)$/.exec(path);
    if (detail && ENTRIES.some((candidate) => candidate.id === decodeURIComponent(detail[1])))
      return route.fulfill({ json: detailOf(decodeURIComponent(detail[1])) });
    return route.fulfill({ status: 404, json: { error: 'development_item_not_found' } });
  });
  return posted;
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `item-tree-${name}.png`), fullPage: true });
}

const views = [
  { name: 'light', width: 1440, colorScheme: 'light' },
  { name: 'dark', width: 1440, colorScheme: 'dark' },
  { name: 'narrow-light', width: 390, colorScheme: 'light' },
  { name: 'narrow-dark', width: 390, colorScheme: 'dark' },
] as const;

for (const view of views) {
  test(`the list groups each mainline with all of its open items (${view.name})`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 900 });
    await page.emulateMedia({ colorScheme: view.colorScheme });
    await mockDevelopment(page);
    await page.goto('/runtime/development?view=list');
    const wide = view.width > 768;
    const row = (id: string) => page.locator(wide ? `tr[data-item-id="${id}"]` : `li[data-card-item-id="${id}"]`);
    await expect(row(ML)).toContainText('未关闭 5');
    await expect(row(ML).locator('[data-legend]')).toHaveText([
      '完成 2',
      '待验收 1',
      '未验收已合入 1',
      '待做 3',
      '撤回 2',
    ]);
    await expect(page.getByRole('link', { name: '判断原因写进运行记录' })).toHaveCount(0);
    await shot(page, `list-folded-${view.name}`);

    await page.getByRole('button', { name: '展开「智能体与对话重做」的子事项' }).click();
    await expect(page.getByRole('link', { name: '判断原因写进运行记录' })).toBeVisible();
    await expect(page.getByRole('link', { name: '运行表按叫醒原因筛选' })).toBeVisible();
    await expect(page.getByRole('link', { name: '后台运行表接口' })).toBeVisible();
    await expect(page.locator('[data-tree-closed="DEV-00000005"]')).toHaveText('已关闭 3 条');
    await expect(page.getByRole('link', { name: '信息栏记住开关状态' })).toHaveCount(0);
    await expect(row('DEV-00000019')).toHaveCount(0);
    await expect(page.locator('[data-tree-section]')).toContainText('其他事项');
    await shot(page, `list-${view.name}`);

    await page.locator('[data-tree-closed="DEV-00000005"]').click();
    await expect(page.getByRole('link', { name: '信息栏记住开关状态' })).toBeVisible();
  });

  test(`the grouped view nests items under their parents (${view.name})`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 900 });
    await page.emulateMedia({ colorScheme: view.colorScheme });
    await mockDevelopment(page);
    await page.goto(view.width > 768 ? '/runtime/development' : `/runtime/development?group=${ML}`);
    const pane = page.locator('[data-sub-item]');
    await expect(pane.first()).toBeVisible();
    const order = await pane.evaluateAll((rows) =>
      rows.map((row) => [
        row.getAttribute('data-sub-item'),
        row.querySelector('[data-tree-depth]')?.getAttribute('data-tree-depth'),
      ]),
    );
    expect(order.slice(0, 5)).toEqual([
      ['DEV-00000014', '1'],
      ['DEV-00000008', '1'],
      [SOUL, '1'],
      ['DEV-00000009', '2'],
      ['DEV-00000010', '2'],
    ]);
    const corners = await pane.evaluateAll((rows) =>
      rows.map((row) => row.querySelector('[data-tree-corner]') !== null),
    );
    expect(corners.every(Boolean)).toBe(true);
    await expect(page.locator(`[data-sub-item="${SOUL}"] [data-sub-item-below]`)).toHaveText('3 条，2 条未完成');
    await shot(page, `groups-${view.name}`);
    if (view.width > 768) {
      await expect(page.locator('[data-mainline-group] [data-item-id="DEV-00000009"]')).toHaveAttribute(
        'data-tree-depth',
        '2',
      );
      await expect(page.locator('[data-mainline-group] [data-item-id="DEV-00000009"] [data-tree-corner]')).toHaveCount(
        1,
      );
      await page.locator('[data-module-group] [data-tree-row] button').nth(1).click();
      await expect(page.locator('[data-sub-item="DEV-00000019"] [data-tree-depth]')).toHaveAttribute(
        'data-tree-depth',
        '2',
      );
    }
  });

  test(`the detail page shows the parent and the child items (${view.name})`, async ({ page }) => {
    await page.setViewportSize({ width: view.width, height: 900 });
    await page.emulateMedia({ colorScheme: view.colorScheme });
    const posted = await mockDevelopment(page);
    await page.goto(`/runtime/development/${SOUL}`);
    const fact = page.locator('[data-facts] [data-parent-fact]');
    await expect(fact.getByRole('link', { name: '智能体与对话重做' })).toBeVisible();
    await expect(page.getByText(/第 \d 层/)).toHaveCount(0);
    const rows = page.locator('[data-children] [data-child-id]');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute('data-segment', 'todo');
    await expect(rows.nth(1)).toHaveAttribute('data-segment', 'review');
    await expect(rows.nth(0).locator('[data-tree-corner]')).toHaveAttribute('data-tree-corner', 'mid');
    await page.locator(`[data-children] [data-tree-closed="${SOUL}"]`).click();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toHaveAttribute('data-segment', 'withdrawn');
    await shot(page, `detail-${view.name}`);

    await page.locator('[data-parent-picker]').click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await shot(page, `picker-${view.name}`);
    await page.getByRole('listbox').getByText('史库核查').click();
    await expect
      .poll(() => posted.map((post) => [post.path, post.body]))
      .toEqual([[`/api/runtime-board/development/${SOUL}/parent`, { parent: CHECKS }]]);
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`closing a mainline with open items asks what to do with them (${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: scheme });
    const posted = await mockDevelopment(page);
    await page.goto(`/runtime/development/${ML}`);
    await page.getByRole('button', { name: '关闭事项' }).click();
    await expect(page.getByText('还有 5 个子事项没关')).toBeVisible();
    await shot(page, `close-blocked-${scheme}`);
    await page.getByRole('button', { name: '一并撤回并关闭' }).click();
    await expect
      .poll(() => posted.map((post) => [post.path, post.body]))
      .toEqual([[`/api/runtime-board/development/${ML}/close`, { children: 'withdraw' }]]);
  });
}
