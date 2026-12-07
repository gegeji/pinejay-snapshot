import { test, expect } from '@playwright/test';
import { loadFixture, clearRuntimeEvents } from '../helpers/seed';
import { snapshotAfterPoll } from '../helpers/snapshot';

test.describe('stuck delivery diagnosis (umbrella §8.1)', () => {
  test.beforeEach(async ({ request }) => {
    await clearRuntimeEvents(request);
    await loadFixture(request, 'stuck-delivery');
  });

  test('6 delivery failures are grouped into one expired issue in history', async ({ page }) => {
    await page.goto('/runtime/problems?view=history');
    await snapshotAfterPoll(page);
    const issue = page.locator('[data-issue-id][data-severity="error"][data-occurrence-count="6"]');
    await expect(issue).toHaveCount(1);
    await expect(issue).toContainText('消息发送已被放弃');
  });

  test('problem detail shows related sessions and machine evidence', async ({ page }) => {
    await page.goto('/runtime/problems?view=history');
    await snapshotAfterPoll(page);
    await page.locator('[data-issue-id][data-occurrence-count="6"] [data-problem-link]').click();
    await expect(page.getByRole('heading', { name: '消息发送已被放弃' })).toBeVisible();
    await page.getByRole('button', { name: /其余 1/ }).click();
    await expect(page.getByRole('link', { name: /^sess_feed_\d+$/ })).toHaveCount(6);
    await expect(page.getByText(/向目标渠道用户 msg_006 投递消息/)).toBeVisible();
    await expect(page.getByText(/feed_intel msg_00[1-6] permanently cancelled/)).toHaveCount(6);
  });

  test('related-session link preserves an aged-out session target', async ({ page }) => {
    await page.goto('/runtime/problems?view=history');
    await snapshotAfterPoll(page);
    await page.locator('[data-issue-id][data-occurrence-count="6"] [data-problem-link]').click();
    await page.getByRole('button', { name: /其余 1/ }).click();
    const sessionLink = page.getByRole('link', { name: 'sess_feed_1', exact: true });
    await sessionLink.click();
    await expect(page).toHaveURL(/\/runtime\/agents(\/|$)/);
    await expect(page.getByRole('navigation', { name: '智能体' })).toBeVisible();
  });
});
