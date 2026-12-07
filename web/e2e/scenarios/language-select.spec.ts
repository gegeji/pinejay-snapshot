import { expect, test, type Page } from '@playwright/test';

const select = (page: Page) => page.locator('select[data-language-select]:visible');

test.describe('language selector', () => {
  test('desktop rail switches in place and saves the choice', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => localStorage.removeItem('nanoclaw-locale'));
    await page.goto('/runtime/problems');
    await expect(page.getByRole('heading', { name: '问题', exact: true }).first()).toBeVisible();
    const menu = page.locator('[data-language-menu]:visible');
    await expect(menu).toHaveAccessibleName('界面语言：简体中文');

    await menu.click();
    await page.getByRole('menuitemradio', { name: 'English' }).click();
    await expect(page.getByRole('heading', { name: 'Problems', exact: true }).first()).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    await page.keyboard.press('Escape');
    await menu.click();
    await page.getByRole('menuitemradio', { name: '日本語' }).click();
    await expect(menu).toHaveAccessibleName('表示言語：日本語');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
    await page.screenshot({ path: testInfo.outputPath('desktop-ja.png') });
    expect(await page.evaluate(() => localStorage.getItem('nanoclaw-locale'))).toBe('ja');
  });

  test('saved choice is applied on load', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => localStorage.setItem('nanoclaw-locale', 'zh-HK'));
    await page.goto('/runtime/problems');
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-HK');
    await expect(page.locator('[data-language-menu]:visible')).toHaveAccessibleName('介面語言：繁體中文（香港）');
  });

  test('mobile "more" sheet offers the selector', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.removeItem('nanoclaw-locale'));
    await page.goto('/runtime/problems');
    await page.getByRole('button', { name: '打开更多页面' }).click();
    await expect(page.locator('[data-mobile-menu]').getByText('语言', { exact: true })).toBeVisible();
    await select(page).selectOption('zh-HK');
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-HK');
    await expect(page.locator('[data-mobile-menu]').getByText('語言', { exact: true })).toBeVisible();
    await expect(page.locator('[data-mobile-menu]')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('mobile-sheet-zh-HK.png') });
  });

  test('login card offers the selector', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.removeItem('nanoclaw-locale'));
    await page.goto('/runtime/login');
    const loginSelect = select(page);
    if ((await loginSelect.count()) === 0)
      test.skip(true, 'test server session is authenticated; login card not shown');
    await loginSelect.selectOption('en');
    await expect(page.getByRole('heading', { name: 'Sign in to Pinejay' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('login-en.png') });
  });
});
