import type { Page } from '@playwright/test';

export async function readEmbeddedSnapshot(page: Page): Promise<string> {
  const text = await page.locator('#nanoclaw-snapshot').textContent();
  if (!text) throw new Error('snapshot script tag empty or missing');
  return text;
}

export async function readEmbeddedSnapshotJson<T = unknown>(page: Page): Promise<T> {
  return JSON.parse(await readEmbeddedSnapshot(page)) as T;
}

export async function snapshotAfterPoll(page: Page): Promise<void> {
  const selector = '#nanoclaw-snapshot';
  const baseline = await page.locator(selector).getAttribute('data-generated-at');
  await page.waitForFunction(
    ([sel, base]) => {
      const el = document.querySelector(sel as string);
      const ts = el?.getAttribute('data-generated-at');
      return ts != null && ts !== base;
    },
    [selector, baseline ?? ''],
    { timeout: 11_000 },
  );
}
