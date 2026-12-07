import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SHOTS = process.env.OFFICE_SHOTS_DIR;
const NOON = new Date('2026-11-28T12:00:00');

const seen = (minutes: number) => new Date(NOON.getTime() - minutes * 60_000).toISOString();
const DESKS = [
  {
    id: 'desk-0a0a0a0a',
    name: 'Host A',
    machine: 'host-a',
    agent: 'codex',
    order: 1,
    lastSeenAt: seen(1),
    createdAt: seen(9000),
    state: 'working',
    members: [{ id: 'desk-0a0a0a0a', machine: 'host-a', agent: 'codex' }],
    work: [{ itemId: 'DEV-1', title: '修史群消息投递失败后重试', agent: 'Codex', startedAt: seen(12) }],
  },
  {
    id: 'desk-0b0b0b0b',
    name: 'Mac Codex',
    machine: 'mac',
    agent: 'codex',
    order: 2,
    lastSeenAt: seen(3),
    createdAt: seen(9000),
    state: 'present',
    members: [
      { id: 'desk-0b0b0b0b', machine: 'mac', agent: 'codex' },
      { id: 'desk-0d0d0d0d', machine: 'mac-mini', agent: 'codex' },
    ],
    work: [],
  },
  {
    id: 'desk-0c0c0c0c',
    name: 'Public',
    machine: 'public',
    agent: null,
    order: 3,
    lastSeenAt: seen(90),
    createdAt: seen(9000),
    state: 'away',
    members: [{ id: 'desk-0c0c0c0c', machine: 'public', agent: null }],
    work: [],
  },
  {
    id: 'desk-0e0e0e0e',
    name: 'mac-mini claude',
    machine: 'mac-mini',
    agent: 'claude',
    order: 4,
    lastSeenAt: seen(900),
    createdAt: seen(9000),
    state: 'away',
    hidden: true,
    members: [{ id: 'desk-0e0e0e0e', machine: 'mac-mini', agent: 'claude' }],
    work: [],
  },
];

async function serve(page: Page, provider: string) {
  const posts: Array<{ path: string; body: unknown }> = [];
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({ json: { configured: true, authenticated: true, provider, username: 'Owner' } }),
  );
  await page.route('**/api/runtime-board/development**', async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'POST') {
      posts.push({ path: url.pathname, body: route.request().postDataJSON() });
      return route.fulfill({ json: { desk: DESKS[0] } });
    }
    if (url.pathname === '/api/runtime-board/development') return route.fulfill({ json: [] });
    if (url.pathname === '/api/runtime-board/development/office')
      return route.fulfill({ json: { desks: DESKS, review: [], lastEvent: 1, events: [] } });
    return route.fulfill({ status: 404, json: { error: 'development_item_not_found' } });
  });
  return posts;
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `desk-list-${name}.png`), fullPage: true });
}

const VIEWS = [
  { name: 'light', width: 1440, colorScheme: 'light' as const },
  { name: 'dark', width: 1440, colorScheme: 'dark' as const },
  { name: 'narrow', width: 390, colorScheme: 'light' as const },
];

test.describe('development desk list', () => {
  for (const view of VIEWS) {
    test(`lists the desks with hidden ones last (${view.name})`, async ({ page }) => {
      await page.clock.install({ time: NOON });
      await page.setViewportSize({ width: view.width, height: 900 });
      await page.emulateMedia({ colorScheme: view.colorScheme });
      await serve(page, 'passkey');
      await page.goto('/runtime/development?view=office');
      await page.locator('[data-desk-list-open]').click();
      const rows = page.locator('[data-desk-row]');
      await expect(rows).toHaveCount(4);
      await expect(rows.last()).toHaveAttribute('data-desk-hidden', 'true');
      await expect(rows.first()).toContainText('Host A');
      await page.locator('[data-desk-row="desk-0c0c0c0c"]').getByRole('button').last().click();
      await expect(page.getByRole('menuitem').first()).toBeVisible();
      await shoot(page, view.name);
    });
  }

  test('renames in place, moves a desk down, hides a desk and splits a merged one', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 1440, height: 900 });
    const posts = await serve(page, 'passkey');
    await page.goto('/runtime/development?view=office');
    await page.locator('[data-desk-list-open]').click();
    const hostA = page.locator('[data-desk-row="desk-0a0a0a0a"]');
    await hostA.getByRole('button').last().click();
    await page.getByRole('menuitem').first().click();
    const field = hostA.getByRole('textbox');
    await field.fill('工位甲');
    await field.press('Enter');
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({
      path: '/api/runtime-board/development/office/desks/desk-0a0a0a0a',
      body: { name: '工位甲' },
    });
    await hostA.getByRole('button').nth(1).click();
    await expect.poll(() => posts.length).toBe(3);
    expect(posts.slice(1).map((post) => post.body)).toEqual([{ order: 2 }, { order: 1 }]);
    const mac = page.locator('[data-desk-row="desk-0b0b0b0b"]');
    await mac.getByRole('button').last().click();
    await page.getByRole('menuitem').nth(2).click();
    await expect.poll(() => posts.length).toBe(4);
    expect(posts[3]).toEqual({
      path: '/api/runtime-board/development/office/desks/desk-0d0d0d0d',
      body: { mergeInto: null },
    });
    await page.locator('[data-desk-row="desk-0c0c0c0c"]').getByRole('button').last().click();
    await page.getByRole('menuitem').last().click();
    await expect.poll(() => posts.length).toBe(5);
    expect(posts[4].body).toEqual({ hidden: true });
  });

  test('merges on a narrow screen through the dialog over the full-screen drawer', async ({ page }) => {
    await page.clock.install({ time: NOON });
    await page.setViewportSize({ width: 390, height: 900 });
    const posts = await serve(page, 'passkey');
    await page.goto('/runtime/development?view=office');
    await page.locator('[data-desk-list-open]').click();
    await page.locator('[data-desk-row="desk-0c0c0c0c"]').getByRole('button').last().click();
    await page.getByRole('menuitem').nth(1).click();
    await page.getByRole('dialog').last().getByRole('button').last().click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({
      path: '/api/runtime-board/development/office/desks/desk-0c0c0c0c',
      body: { mergeInto: 'desk-0a0a0a0a' },
    });
  });

  test('gives no desk button to a session that is not a person on the website', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await serve(page, 'agent');
    await page.goto('/runtime/development?view=office');
    await expect(page.locator('[data-office-scene]').first()).toBeVisible();
    await expect(page.locator('[data-desk-list-open]')).toHaveCount(0);
  });
});
