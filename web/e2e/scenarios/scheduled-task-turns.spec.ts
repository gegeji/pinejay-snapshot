import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, type Page } from '@playwright/test';

import { writeSyntheticLongSession } from '../helpers/long-session';
import { E2E_BASE } from '../helpers/port';

const BASE = E2E_BASE;
const SHOTS = process.env.SCHEDULED_TURNS_SHOTS_DIR;
const PROMPT = Array.from({ length: 9 }, (_, index) => `Synthetic compiler step ${index + 1}.`).join('\n');

async function shot(page: Page, name: string, selector?: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const path = resolve(SHOTS, `${name}.png`);
  if (selector) await page.locator(selector).first().screenshot({ path });
  else await page.screenshot({ path, fullPage: false });
}

test('scheduled task runs read as turns with their trigger, result and unsent summary', async ({ page, request }) => {
  const suffix = Date.now().toString(36);
  const sessionId = `e2e_sched_${suffix}`;
  const seeded = await request.post(`${BASE}/__test/seed-long-session`, {
    data: { sessionId, agentGroupId: `e2e_sched_group_${suffix}`, turns: 2 },
  });
  expect(seeded.ok(), await seeded.text()).toBeTruthy();
  const paths = (await seeded.json()) as { inboundPath: string; outboundPath: string; sessionDir: string };
  writeSyntheticLongSession({ ...paths, sessionId, turns: 2, callsPerTurn: 2 });

  const inbound = new Database(paths.inboundPath);
  const insert = inbound.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, recurrence, series_id, tries, trigger, content)
     VALUES (?, ?, 'task', ?, ?, ?, '0 */2 * * *', 'synthetic-compiler-2h', 0, 1, ?)`,
  );
  const content = JSON.stringify({ prompt: PROMPT, suppress_result_text: true });
  insert.run('task-ok', 200, '2026-10-01T06:00:00.000Z', 'completed', '2026-10-01T08:05:00.000Z', content);
  insert.run('task-failed', 202, '2026-10-01T08:06:00.000Z', 'failed', '2026-10-01T08:15:00.000Z', content);
  insert.run('task-next', 204, '2026-10-01T08:16:00.000Z', 'pending', '2999-01-01T00:00:00.000Z', content);
  inbound.close();
  const outbound = new Database(paths.outboundPath);
  outbound
    .prepare(
      `INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('task-ok', 'completed', '2026-10-01T08:06:00.000Z')`,
    )
    .run();
  outbound.close();

  for (const [taskId, outcomeStatus, artifacts] of [
    ['task-ok', 'completed', [{ type: 'file_changed', target: 'notes.md', detail: '' }]],
    ['task-failed', 'failed', []],
  ] as const) {
    const injected = await request.post(`${BASE}/__test/inject-event`, {
      data: {
        severity: 'info',
        summary: 'synthetic outcome',
        sessionId,
        taskId,
        detail: {
          kind: 'task.outcome',
          seriesId: 'synthetic-compiler-2h',
          outcomeStatus,
          artifacts,
          empty: artifacts.length === 0,
          durationMs: 41_000,
        },
      },
    });
    expect(injected.ok(), await injected.text()).toBeTruthy();
  }

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/runtime/agents/e2e_sched_group_${suffix}/sessions/${sessionId}`);
  await expect(page.locator('[data-turn-id]')).toHaveCount(4);

  const ok = page.locator('[data-turn-id="task-ok"]');
  const trigger = ok.locator('[data-message-role="task"]');
  await expect(trigger).toContainText('定时任务，每 2 小时运行一次');
  await expect(trigger).toContainText('synthetic-compiler-2h');
  const agent = ok.locator('[data-message-role="agent"]');
  await expect(agent.locator('[data-technical-chip="turn"]')).toHaveText('第 2 轮');
  await expect(agent).toContainText('已完成');
  await expect(agent.locator('[data-technical-chip="task-outcome"]')).toContainText('改动文件 1 个');
  await ok.scrollIntoViewIfNeeded();
  await shot(page, '01-scheduled-turn', '[data-turn-id="task-ok"]');

  await trigger.getByRole('button', { name: '查看提示词' }).click();
  const prompt = ok.locator('[data-task-prompt]');
  await expect(prompt).toContainText('Synthetic compiler step 6.');
  await expect(prompt).not.toContainText('Synthetic compiler step 7.');
  await shot(page, '02-prompt-open', '[data-turn-id="task-ok"]');
  await prompt.getByRole('button', { name: '显示全部 9 行' }).click();
  await expect(prompt).toContainText('Synthetic compiler step 9.');

  const failed = page.locator('[data-turn-id="task-failed"] [data-message-role="agent"]');
  await expect(failed).toContainText('失败');
  await expect(page.locator('[data-turn-id="task-next"]')).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await ok.scrollIntoViewIfNeeded();
  await shot(page, '03-narrow', '[data-turn-id="task-ok"]');
});
