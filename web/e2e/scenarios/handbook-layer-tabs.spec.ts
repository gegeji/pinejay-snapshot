import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const SHOTS = process.env.HANDBOOK_TABS_SHOTS_DIR;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: false });
}

const VIEWS = [
  { name: 'light-wide', width: 1440, height: 1100, colorScheme: 'light' },
  { name: 'dark-wide', width: 1440, height: 1100, colorScheme: 'dark' },
  { name: 'narrow-light', width: 390, height: 900, colorScheme: 'light' },
  { name: 'narrow-dark', width: 390, height: 900, colorScheme: 'dark' },
] as const;

for (const view of VIEWS) {
  test(`an introduction chapter reads in one column (${view.name})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: view.colorScheme });
    await page.setViewportSize({ width: view.width, height: view.height });
    await page.goto('/runtime/docs/system/introduction');
    await expect(page.locator('[data-handbook-article] h2').first()).toBeVisible();
    await expect(page.getByRole('tablist', { name: '本章分层' })).toHaveCount(0);
    await shot(page, view.name);
  });
}

test('a link to the next introduction chapter opens it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/runtime/docs/system/introduction');
  await page.locator('[data-handbook-article]').getByRole('link', { name: '核心概念' }).last().click();
  await expect(page).toHaveURL(/\/runtime\/docs\/system\/concepts/);
  await expect(page.locator('[data-handbook-article] h2').first()).toBeVisible();
});

test('the change history of an introduction chapter opens', async ({ page }) => {
  await page.goto('/runtime/docs/system/concepts');
  await page.getByRole('button', { name: '查看这篇的修改记录' }).click();
  await expect(page.locator('[data-handbook-diff]')).toBeVisible();
});
