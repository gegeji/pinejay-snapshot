import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

import { writeSyntheticLongSession } from '../helpers/long-session';
import { E2E_BASE } from '../helpers/port';

const BASE = E2E_BASE;
const SHOTS = process.env.TURN_PAGES_SHOTS_DIR;
const TURNS = 36;
const CALLS = 30;
const MIX_TURN = 18;
const PROTOCOL_WORDS = [
  'input_text',
  'fulfilled',
  'rejected',
  'chunk_id',
  'wall_time_seconds',
  'Script completed',
  'call_id',
  'Chunk ID',
  'Original token count',
];

function turnId(index: number): string {
  return `synthetic-msg-${String(index).padStart(3, '0')}`;
}

async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const path = resolve(SHOTS, `${name}.png`);
  if (selector) await page.locator(selector).first().screenshot({ path });
  else await page.screenshot({ path, fullPage: false });
}

async function screenTop(page: Page, key: string): Promise<number> {
  return page.evaluate(
    (ledgerKey) => document.querySelector<HTMLElement>(`[data-ledger-key="${ledgerKey}"]`)!.getBoundingClientRect().top,
    key,
  );
}

async function loadAllTurns(page: Page, total: number): Promise<void> {
  const line = page.locator('[data-load-earlier-turns]');
  await expect
    .poll(
      async () => {
        if (await line.isEnabled()) await line.click();
        return page.locator('[data-turn-id]').count();
      },
      { timeout: 20_000, intervals: [500] },
    )
    .toBe(total);
}

async function openTurnDrawer(page: Page, turn: Locator): Promise<Locator> {
  const close = page.locator('[data-turn-drawer-close]');
  if ((await close.count()) > 0) {
    await close.click();
    await expect(page.locator('[data-turn-drawer]')).toHaveCount(0);
  }
  await turn.locator('[data-process-toggle]').click();
  const drawer = page.locator('[data-turn-drawer]');
  await expect(drawer).toHaveAttribute('data-turn-drawer-turn', (await turn.getAttribute('data-turn-id'))!);
  await expect(drawer.locator('[data-process-gantt]')).toBeVisible();
  return drawer;
}

async function openDrawerTab(page: Page, name: string): Promise<Locator> {
  await page.getByRole('tab', { name }).click();
  return page.locator('[data-turn-drawer]');
}

async function scrollLedgerToTop(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (
      let node = document.querySelector<HTMLElement>('[data-conversation-ledger]');
      node;
      node = node.parentElement
    ) {
      if (node.scrollTop > 0) node.scrollTop = 0;
    }
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  });
}

async function openLongSession(page: Page, request: APIRequestContext): Promise<void> {
  const suffix = Date.now().toString(36);
  const sessionId = `e2e_turns_${suffix}`;
  const seeded = await request.post(`${BASE}/__test/seed-long-session`, {
    data: { sessionId, agentGroupId: `e2e_turns_group_${suffix}`, turns: TURNS },
  });
  expect(seeded.ok(), await seeded.text()).toBeTruthy();
  const paths = (await seeded.json()) as { inboundPath: string; outboundPath: string; sessionDir: string };
  writeSyntheticLongSession({ ...paths, sessionId, turns: TURNS, callsPerTurn: CALLS, toolMixTurns: [MIX_TURN] });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/runtime/agents/e2e_turns_group_${suffix}/sessions/${sessionId}`);
}

test('a long session loads by turn and preserves the selected trace and scroll anchor', async ({ page, request }) => {
  test.slow();
  await openLongSession(page, request);
  const history = page.locator('[data-turn-history]');
  const loadEarlier = page.locator('[data-load-earlier-turns]');
  await expect(history).toContainText(`共 ${TURNS} 轮，已显示第 27 至 ${TURNS} 轮`);
  await expect(history).toContainText('加载更早的轮次');
  await expect(history).not.toContainText('上滑');
  await expect(page.locator('[data-turn-id]')).toHaveCount(10);
  await expect(loadEarlier).toHaveCount(1);
  await shot(page, '01-opened-at-newest');

  const olderPageRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/turns?cursor=')) olderPageRequests.push(request.url());
  });
  await scrollLedgerToTop(page);
  await page.waitForTimeout(1_500);
  await scrollLedgerToTop(page);
  await page.waitForTimeout(500);
  await expect(page.locator('[data-read-only-conversation] h1').first()).toBeInViewport();
  await expect(page.locator('[data-turn-id]')).toHaveCount(10);
  await expect(history).toContainText(`已显示第 27 至 ${TURNS} 轮`);
  expect(olderPageRequests).toEqual([]);
  await shot(page, '00-scrolled-to-header');

  await page.route('**/turns?cursor=*', async (route) => {
    await new Promise((done) => setTimeout(done, 600));
    await route.continue();
  });
  const anchorKey = 'turn:synthetic-msg-026';
  const anchorBefore = await screenTop(page, anchorKey);
  await loadEarlier.click();
  await expect(page.locator('[data-turn-id]')).toHaveCount(20);
  await expect(history).toContainText(`共 ${TURNS} 轮，已显示第 17 至 ${TURNS} 轮`);
  expect(olderPageRequests).toHaveLength(1);
  const anchorAfter = await screenTop(page, anchorKey);
  expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThanOrEqual(2);
  await shot(page, '03-after-loading-earlier');

  const mixTurn = page.locator(`[data-turn-id="${turnId(MIX_TURN)}"]`);
  await expect(mixTurn.locator('[data-technical-chip="tools"]')).toContainText('1 次失败');
  const mix = await openTurnDrawer(page, mixTurn);
  await expect(mix.locator('[data-process-summary]')).toContainText('1 次失败');
  const commandRow = mix.locator('[data-trace-row="step"]', { hasText: 'echo synthetic step 1' }).first();
  await commandRow.click();
  const card = mix.locator('[data-trace-detail]');
  await expect(card).toContainText('命令');
  await expect(card).toContainText('synthetic step 1');
  const mixText = (await mix.textContent()) ?? '';
  for (const word of [...PROTOCOL_WORDS, 'mcp__chronicle']) expect(mixText, word).not.toContain(word);
  await expect(page.locator('[data-turn-id]')).toHaveCount(20);
  expect(olderPageRequests).toHaveLength(1);
  await expect(page.getByText('技术轨迹尚未加载')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /加载更早对话|加载更早技术轨迹|加载这一轮/ })).toHaveCount(0);

  const newest = page.locator(`[data-turn-id="synthetic-msg-${String(TURNS - 1).padStart(3, '0')}"]`);
  await openTurnDrawer(page, newest);
  const groups = (await openDrawerTab(page, '设置与用量')).locator('[data-turn-record-groups]');
  await expect(groups.locator('[data-record-group]')).toHaveCount(2);
  await expect(groups).toContainText('上一轮是 synthetic-codex-model，推理强度 中');
  await expect(groups.locator('[data-usage-row="input"]')).toContainText('缓存命中 32K');
  await shot(page, '02-grouped-records');
  await page.locator('[data-turn-drawer-close]').click();
  await expect(page.locator('[data-turn-drawer]')).toHaveCount(0);

  await loadAllTurns(page, TURNS);
  await expect(page.locator('[data-turn-id]')).toHaveCount(TURNS);
  await expect(history).toHaveText(`共 ${TURNS} 轮，已全部显示`);
  await expect(loadEarlier).toBeDisabled();
  const first = page.locator('[data-turn-id="synthetic-msg-000"]');
  const firstDrawer = await openTurnDrawer(page, first);
  await expect(firstDrawer.locator('[data-process-summary]')).toContainText(`调用工具 ${CALLS} 次`);
  await expect((await openDrawerTab(page, '设置与用量')).locator('[data-turn-record-groups]')).not.toContainText(
    '上一轮是',
  );
  await shot(page, '04-first-turn');
});

for (const start of [TURNS - 10, TURNS - 20]) {
  test(`each turn on the page starting at ${start + 1} displays its own trace`, async ({ page, request }) => {
    test.slow();
    await openLongSession(page, request);
    if (start < TURNS - 10) await page.locator('[data-load-earlier-turns]').click();
    const drawer = await openTurnDrawer(page, page.locator(`[data-turn-id="${turnId(start)}"]`));
    for (let index = start; index < start + 10; index += 1) {
      if (index > start) await page.locator('[data-turn-drawer-next]').click();
      await expect(drawer).toHaveAttribute('data-turn-drawer-turn', turnId(index));
      await expect(drawer.locator('[data-process-gantt]')).toBeVisible();
      await expect(drawer.locator('[data-process-summary]')).toContainText(
        index === MIX_TURN ? '1 次失败' : `调用工具 ${CALLS} 次`,
      );
    }
  });
}

test('a session that switched to Claude shows each Claude turn with its own calls and results', async ({
  page,
  request,
}) => {
  const suffix = Date.now().toString(36);
  const sessionId = `e2e_claude_${suffix}`;
  const turns = 14;
  const calls = 4;
  const claudeTurns = Array.from({ length: 8 }, (_, index) => index + 6);
  const seeded = await request.post(`${BASE}/__test/seed-long-session`, {
    data: { sessionId, agentGroupId: `e2e_claude_group_${suffix}`, turns },
  });
  expect(seeded.ok(), await seeded.text()).toBeTruthy();
  const paths = (await seeded.json()) as { inboundPath: string; outboundPath: string; sessionDir: string };
  writeSyntheticLongSession({ ...paths, sessionId, turns, callsPerTurn: calls, claudeTurns });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/runtime/agents/e2e_claude_group_${suffix}/sessions/${sessionId}`);
  await expect(page.locator('[data-turn-id]')).toHaveCount(10);
  await loadAllTurns(page, turns);

  for (let index = 0; index < turns; index += 1) {
    const turn = page.locator(`[data-turn-id="${turnId(index)}"]`);
    await expect(turn.locator('[data-technical-chip="tools"]')).toContainText(
      claudeTurns.includes(index) ? `工具 ${calls} 次中 ${calls / 2} 次失败` : `工具 ${calls} 次全部成功`,
    );
  }
  const claudeTurn = page.locator(`[data-turn-id="${turnId(9)}"]`);
  const trace = await openTurnDrawer(page, claudeTurn);
  await expect(trace).toContainText('echo claude step 1');
  await expect(trace).not.toContainText('toolUseResult');
  await expect(page.getByText('这一轮没有技术轨迹记录')).toHaveCount(0);
  await shot(page, '05-claude-turn');
});
