import { test, expect } from '@playwright/test';
import { clearRuntimeEvents, seedRuntimeEvents } from '../helpers/seed';
import { snapshotAfterPoll } from '../helpers/snapshot';

test.describe('silent failure diagnosis (umbrella §8.2)', () => {
  test.beforeEach(async ({ request }) => {
    await clearRuntimeEvents(request);
  });

  test('injected event-write-failed surfaces in Incidents within 6s', async ({ page, request }) => {
    await page.goto('/runtime/problems');
    await seedRuntimeEvents(request, [
      {
        kind: 'observability.event-write-failed',
        severity: 'warn',
        sessionId: 'sess_silent_1',
        summary: 'silent failure smoke',
        detail: {
          originalKind: 'session-db-unreadable',
          error: 'mock SQLITE_CORRUPT',
          throwSite: 'session-manager.ts:getContainerState',
        },
      },
    ]);
    await snapshotAfterPoll(page);
    const issue = page.locator('[data-issue-id][data-occurrence-count="1"]').filter({
      hasText: 'silent failure smoke',
    });
    await expect(issue).toBeVisible({ timeout: 6_000 });
  });

  test('sessions remain empty after an event-only seed', async ({ page, request }) => {
    await seedRuntimeEvents(request, [
      {
        kind: 'observability.event-write-failed',
        severity: 'warn',
        sessionId: 'sess_silent_2',
        summary: 'silent failure session row probe',
        detail: { originalKind: 'session-db-unreadable', error: 'SQLITE_CORRUPT' },
      },
    ]);
    await page.goto('/runtime/sessions');
    await expect(page).toHaveURL(/\/runtime\/agents(\/|$)/);
    await snapshotAfterPoll(page);
    await expect(page.locator('[data-nav-conversation="sess_silent_2"]')).toHaveCount(0);
  });
});
