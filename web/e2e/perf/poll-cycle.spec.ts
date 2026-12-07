import { test, expect } from '@playwright/test';
import { clearRuntimeEvents, seedRuntimeEvents } from '../helpers/seed';

test('poll-cycle DOM update under 6s p95 (sub-10 §G)', async ({ page, request }) => {
  test.setTimeout(120_000);

  await clearRuntimeEvents(request);
  await page.goto('/runtime/problems');

  const samples: number[] = [];

  for (let i = 0; i < 5; i++) {
    const baseline = await page.locator('#nanoclaw-snapshot').getAttribute('data-generated-at');

    await seedRuntimeEvents(request, [
      {
        kind: 'observability.event-write-failed',
        severity: 'warn',
        sessionId: `sess_perf_${i}`,
        summary: `perf probe ${i}`,
        detail: { i },
      },
    ]);

    const t0 = Date.now();
    await page.waitForFunction(
      ([sel, base]: [string, string]) => {
        const el = document.querySelector(sel);
        const ts = el?.getAttribute('data-generated-at');
        return ts != null && ts !== base;
      },
      ['#nanoclaw-snapshot', baseline ?? ''] as [string, string],
      { timeout: 6_000 },
    );
    samples.push(Date.now() - t0);
  }

  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95)] ?? samples.at(-1)!;

  console.log('[perf] poll-cycle samples (ms):', samples, 'p95:', p95);

  expect(p95, `p95=${p95}ms exceeds 6 000ms loose ceiling`).toBeLessThan(6_000);
});
