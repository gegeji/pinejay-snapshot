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

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const OWN = 3301;
const TEXT = '说实话，这本小说的结尾写得太仓促了。示例丙的读书会下周还要讨论它。';
const writes = { mode: 'on', envLocked: false, applied: 1, limit: 5, open: true };

const option = (o: Record<string, unknown>) => ({
  basis: null,
  steps: null,
  opens: null,
  confirmable: false,
  error: null,
  consequence: '',
  ...o,
});

const generated = {
  requestId: 61,
  source: 'generated',
  fallback: null,
  status: 'ready',
  category: 'wrong_holder',
  customLabel: null,
  customReason: null,
  objectTitle: '示例午认为这本小说的结尾写得太仓促',
  tendency: '系统倾向：这是你自己的看法',
  blocks: [
    {
      kind: 'question',
      text: '「说实话，这本小说的结尾写得太仓促了」是谁的看法？',
      objectTitle: '示例午认为…',
    },
    {
      kind: 'choice',
      id: 'main',
      multiple: false,
      recommended: 'a',
      options: [
        option({
          id: 'a',
          label: '我自己的看法',
          consequence: '选这个会把说话人从示例午改成你，内容不变',
          basis: { text: '这是你自己写的笔记', evidence: [{ fragmentId: OWN, quote: '说实话' }] },
          steps: [{ op: 'rewrite', statement: 9001, set: { holder_id: 1 } }],
          confirmable: true,
        }),
        option({ id: 'b', label: '别人的看法', consequence: '选这个会出现搜索，选任何人物或集合', opens: 'who' }),
        option({
          id: 'c',
          label: '我也不清楚',
          consequence: '选这个会保留原样，标为证据不足，不再问',
          steps: [{ op: 'close', how: 'unknown' }],
          confirmable: true,
        }),
      ],
    },
    {
      kind: 'entity-picker',
      id: 'who',
      multiple: false,
      types: ['person', 'group'],
      allowCreate: true,
      recommended: [],
      target: { statements: [9001], role: 'holder' },
    },
    { kind: 'quote', fragmentId: OWN, excerpt: '说实话，这本小说的结尾写得太仓促了', highlights: ['说实话'] },
    {
      kind: 'change-list',
      option: 'a',
      lines: [{ kind: 'rewrite', text: '示例午认为…', to: '用户认为…', step: 0 }],
    },
    {
      kind: 'change-list',
      option: 'c',
      lines: [{ kind: 'close', text: 'unknown', step: 0 }],
    },
    {
      kind: 'side-finding',
      title: '示例丙的读书会可能被记成了好几份档案',
      detail: '「示例丙的读书会」「示例丙读书小组」名字相近',
      entities: [
        { id: 612, name: '示例丙的读书会', type: 'group', statements: 6 },
        { id: 615, name: '示例丙读书小组', type: 'group', statements: 3 },
      ],
      statements: [],
      settled: null,
    },
  ],
  dropped: [],
  error: null,
  model: 'claude',
  generatedAt: ago(1),
  basis: 'x',
};

const groupTemplate = {
  ...generated,
  source: 'template',
  fallback: 'stale',
  category: 'group',
  objectTitle: '示例巳小组',
  tendency: null,
  blocks: [
    { kind: 'question', text: 'x', objectTitle: '示例巳小组', copy: 'group' },
    {
      kind: 'choice',
      id: 'main',
      multiple: false,
      recommended: 'rows',
      options: [
        option({ id: 'rows', label: '逐条定', copy: 'rows', params: { n: '2' }, opens: 'rows' }),
        option({ id: 'write', label: '我来写', copy: 'write', opens: 'write' }),
        option({
          id: 'unsure',
          label: '我也不清楚',
          copy: 'groupUnsure',
          steps: [{ op: 'close', how: 'unknown' }],
          confirmable: true,
        }),
      ],
    },
    {
      kind: 'per-statement',
      id: 'rows',
      role: 'any',
      rows: [
        {
          statementId: 51,
          content: '示例巳小组说只能摆 6 个展台',
          current: { id: 9, name: '示例巳小组', type: 'group' },
          candidates: [{ id: 3, name: '示例巳', type: 'person' }],
          suggested: null,
          allow: ['unknown', 'retract'],
        },
        {
          statementId: 52,
          content: '示例巳小组打算换到二楼活动室',
          current: { id: 9, name: '示例巳小组', type: 'group' },
          candidates: [{ id: 3, name: '示例巳', type: 'person' }],
          suggested: null,
          allow: ['retract'],
        },
      ],
    },
    { kind: 'followup', id: 'write', question: '写下你知道的', why: null, answers: [], copy: 'write' },
  ],
};

function row(id: number, view: unknown, answers: unknown[] = [], status = 'asked') {
  return {
    id,
    request_type: 'correction_target',
    status,
    question: '核查发现陈述 #9001 可能有误',
    context: JSON.stringify({ statement_id: 9001 }),
    source_fragment_ids: JSON.stringify([OWN]),
    related_entities: JSON.stringify([]),
    related_events: '[]',
    related_targets: '[]',
    created_at: ago(3),
    status_changed_at: null,
    resolution_note: null,
    revision: 'c'.repeat(64),
    adjudication: 'user',
    suggestion: null,
    current_values: '[]',
    answer: null,
    finding: null,
    asked_count: 1,
    last_asked_at: ago(2),
    next_ask_after: null,
    answer_revision: 'd'.repeat(64),
    answers: JSON.stringify(answers),
    answer_writes: JSON.stringify(writes),
    check_view: JSON.stringify(view),
    verify_record_id: null,
  };
}

async function mockChronicle(page: Page, rows: Record<number, unknown>) {
  const posted: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/runtime-board/modules', (route) => route.fulfill({ json: MODULES }));
  await page.route('**/api/chronicle/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/chronicle/check-actions/')) {
      posted.push({ path, body: route.request().postDataJSON() });
      return route.fulfill({ json: { ok: true, id: 61, answerId: 20, state: 'applied' } });
    }
    let payload: unknown = { columns: [], rows: [] };
    const issue = /^\/api\/chronicle\/checks\/issues\/(\d+)$/.exec(path);
    if (issue) payload = { columns: [], rows: rows[Number(issue[1])] ? [rows[Number(issue[1])]] : [] };
    else if (path === `/api/chronicle/statement-fragments/${OWN}`)
      payload = {
        view: 'fragment',
        fragment: {
          id: OWN,
          raw_text: TEXT,
          said_at: '2026-09-24T19:40:00.000Z',
          created_at: '2026-09-24T19:40:00.000Z',
        },
        source: { documents: [] },
        statements: [],
        references: [],
      };
    await route.fulfill({ json: { ok: true, payload } });
  });
  return posted;
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `check-issue-${name}.png`), fullPage: true });
}

const views = [
  { name: 'light', width: 1440, colorScheme: 'light' },
  { name: 'dark', width: 1440, colorScheme: 'dark' },
  { name: 'narrow-light', width: 390, colorScheme: 'light' },
] as const;

for (const view of views) {
  test(`a generated view: question, options with basis, change list and a side finding (${view.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: view.width, height: 1000 });
    await page.emulateMedia({ colorScheme: view.colorScheme });
    const posted = await mockChronicle(page, { 61: row(61, generated) });
    await page.goto('/runtime/m/chronicle/clarifications/61');
    await expect(page.locator('h1')).toHaveText(generated.objectTitle);
    await expect(page.getByText('说话人归错')).toBeVisible();
    await expect(page.getByText('依据：这是你自己写的笔记')).toBeVisible();
    await expect(page.getByText('系统会这样改')).toBeVisible();
    await expect(page.getByText('顺带发现，单独确认，不算进上面的修改')).toBeVisible();
    await shot(page, `generated-${view.name}`);
    await page.getByRole('button', { name: '确认修改' }).click();
    await expect.poll(() => posted.map((p) => p.path)).toContain('/api/chronicle/check-actions/issues/61/choose');
    expect(posted[0]!.body).toMatchObject({
      revision: 'd'.repeat(64),
      choice: { kind: 'option', source: 'generated', option: 'a' },
    });
  });
}

test('a stale view falls back to the template and a table is filled in row by row', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const posted = await mockChronicle(page, { 62: row(62, groupTemplate) });
  await page.goto('/runtime/m/chronicle/clarifications/62');
  await expect(page.getByText('这页的内容已经变了，正在重新整理')).toBeVisible();
  await expect(page.getByText('已定 0 / 2')).toBeVisible();
  await shot(page, 'template-group');
  const rows = page.locator('[data-row]');
  await rows.nth(0).getByRole('button').click();
  await page.getByRole('menuitemradio', { name: '不知道是谁说的' }).click();
  await page.keyboard.press('Escape');
  await rows.nth(1).getByRole('button').click();
  await page.getByRole('menuitemradio', { name: '示例巳' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '看改动' }).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]!.body).toMatchObject({
    choice: { kind: 'rows', source: 'template', block: 'rows', picks: { '51': 'unknown', '52': 3 } },
  });
});

test('a written answer shows the drafted changes before writing', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const draft = {
    id: 9,
    choice: 'rewrite',
    input: { kind: 'rewrite', text: '是示例亥说的' },
    plan: { text: '是示例亥说的', planLines: [{ kind: 'rewrite', text: '示例午认为…', to: '示例亥认为…', step: 0 }] },
    state: 'preview',
    error: null,
    result: null,
    createdAt: ago(0),
    appliedAt: null,
    undoneAt: null,
  };
  const posted = await mockChronicle(page, { 62: row(62, groupTemplate, [draft]) });
  await page.goto('/runtime/m/chronicle/clarifications/62');
  await expect(page.getByText('示例午认为… 改为 示例亥认为…')).toBeVisible();
  await page.getByRole('button', { name: '确认修改' }).click();
  await expect.poll(() => posted.map((p) => p.path)).toEqual(['/api/chronicle/check-actions/issues/62/apply-draft']);
});

test('after an answer the page says when and offers to undo it', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  const applied = {
    id: 9,
    choice: 'option',
    input: { kind: 'option', option: 'a' },
    plan: { label: '我自己的看法' },
    state: 'applied',
    error: null,
    result: null,
    createdAt: ago(0),
    appliedAt: ago(0),
    undoneAt: null,
  };
  const posted = await mockChronicle(page, { 63: row(63, generated, [applied], 'resolved') });
  await page.goto('/runtime/m/chronicle/clarifications/63');
  await expect(page.getByText('已解决')).toBeVisible();
  await expect(page.getByText(/回答：我自己的看法/).first()).toBeVisible();
  await page.getByRole('button', { name: '撤销这次修改' }).click();
  await expect.poll(() => posted.map((p) => p.path)).toEqual(['/api/chronicle/check-actions/issues/63/undo-answer']);
});
