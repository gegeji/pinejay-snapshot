import { expect, test, type Page } from '@playwright/test';

import { enableChronicleModule } from '../helpers/chronicle-module';

const transcript = [
  {
    id: 'u1',
    role: 'user',
    text: '刚从木工课回来，示例小禾说下学期想在甲岭街道的社区中心开一个星期六木工班。',
    at: '2026-11-21T10:05:10.000Z',
  },
  { id: 'l1', role: 'lookup', text: '查了档案：示例小禾', at: '2026-11-21T10:05:11.000Z', tool: 'get_entity_brief' },
  {
    id: 'a1',
    role: 'assistant',
    text: '听起来是个新计划。档案里记着她今年五月才开始学木工，之前一直在做书籍装帧。她打算自己带班，还是请社区中心的老师一起上？',
    at: '2026-11-21T10:05:15.000Z',
  },
  { id: 'u2', role: 'user', text: '她跟以前一起做装帧的松果手作社还有往来。', at: '2026-11-21T10:07:10.000Z' },
];

const base = {
  id: 'voice-demo',
  title: '上午聊起示例小禾的木工班',
  mode: 'gpt-live',
  model: 'gpt-live-1.1 + gpt-6.2-sol',
  started_at: '2026-11-21T10:05:00.000Z',
  ended_at: '2026-11-21T10:10:37.000Z',
  duration_sec: 337,
  tool_call_count: 1,
  transcript,
  looked_up_cards: [{ id: 2, type: 'person', canonicalName: '示例小禾' }],
  draft_date: '2026-11-21',
  draft_title: '上午聊起示例小禾的木工班',
  draft_text:
    '上完木工课。示例小禾说下学期想在甲岭街道的社区中心开一个星期六木工班。\n\n她跟以前一起做装帧的松果手作社还有往来。',
  committed_document_key: null,
  committed_at: null,
  error_message: null,
};

async function mockVoice(page: Page, session: Record<string, unknown>, commit?: { status: number; body: unknown }) {
  await enableChronicleModule(page);
  await page.route('**/api/chronicle/voice/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/chronicle/voice/sessions') {
      await route.fulfill({
        json: {
          ok: true,
          enabled: true,
          configured: true,
          defaultMode: 'gpt-live',
          modes: [
            { id: 'gpt-live', available: true, model: 'gpt-live-1.1' },
            { id: 'gpt-realtime', available: true, model: 'gpt-realtime-2.1' },
            { id: 'gemini-live', available: true, model: 'gemini' },
          ],
          maxToolCalls: null,
          maxDurationSec: 1800,
          sessions: [session],
        },
      });
      return;
    }
    if (url.pathname.endsWith('/draft/commit') && commit) {
      await route.fulfill({ status: commit.status, json: commit.body });
      return;
    }
    await route.fulfill({ json: { ok: true, session, maxToolCalls: null } });
  });
}

async function open(page: Page, theme: 'light' | 'dark') {
  await page.addInitScript((savedTheme) => {
    localStorage.setItem('nanoclaw-locale', 'zh-CN');
    localStorage.setItem('nanoclaw-theme', savedTheme);
  }, theme);
  await page.goto('/runtime/m/chronicle/voice');
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

test.describe('chronicle voice page matches the approved boards', () => {
  test.use({ viewport: { width: 1440, height: 904 } });

  test('call transcript uses the Ask Chronicle turns and a 320 rail', async ({ page }, testInfo) => {
    await mockVoice(page, { ...base, status: 'committed', committed_document_key: 'voice:voice-demo' });
    await open(page, 'light');
    await page.getByRole('tab', { name: /通话转写/ }).click();
    const bubble = page.locator('[data-chat-turn="user"] > div').last();
    await expect(bubble).toBeVisible();
    const styles = await bubble.evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        radius: s.borderTopLeftRadius,
        top: s.paddingTop,
        left: s.paddingLeft,
        size: s.fontSize,
        max: s.maxWidth,
      };
    });
    expect(styles).toEqual({ radius: '12px', top: '9px', left: '14px', size: '14px', max: '640px' });
    const gap = await page
      .locator('[data-chat-turn]')
      .first()
      .evaluate((el) => getComputedStyle(el.parentElement as HTMLElement).rowGap);
    expect(gap).toBe('24px');
    const rail = await page.getByRole('complementary', { name: '语音通话列表' }).boundingBox();
    expect(Math.round(rail?.width ?? 0)).toBe(320);
    await page.screenshot({ path: testInfo.outputPath('voice-transcript-light.png') });
  });

  test('draft waiting for review offers regenerate next to discard and commit', async ({ page }, testInfo) => {
    await mockVoice(page, { ...base, status: 'draft_ready' });
    await open(page, 'dark');
    const row = page.getByRole('button', { name: '重新生成' }).locator('..');
    await expect(row.getByRole('button')).toHaveText(['重新生成', '放弃草稿', '确认入库']);
    await page.screenshot({ path: testInfo.outputPath('voice-draft-ready-dark.png') });
  });

  test('committed call keeps only regenerate', async ({ page }, testInfo) => {
    await mockVoice(page, { ...base, status: 'committed', committed_document_key: 'voice:voice-demo' });
    await open(page, 'dark');
    await expect(page.getByRole('button', { name: '重新生成' })).toBeVisible();
    await expect(page.getByRole('button', { name: '确认入库' })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('voice-committed-dark.png') });
  });

  test('a version that needs classifying shows the warning bar with the paste link', async ({ page }, testInfo) => {
    await mockVoice(
      page,
      { ...base, status: 'draft_ready', committed_document_key: 'voice:voice-demo' },
      { status: 409, body: { ok: false, code: 'NEEDS_CLASSIFICATION', error: 'classify on the drafts page' } },
    );
    await open(page, 'dark');
    await page.getByRole('button', { name: '确认入库' }).click();
    await expect(page.getByText('有改动涉及已抽取的陈述，需逐段选分类后入库。')).toBeVisible();
    await expect(page.getByRole('link', { name: '粘贴提交' })).toHaveAttribute(
      'href',
      /\/m\/chronicle\/drafts\/paste$/,
    );
    await page.screenshot({ path: testInfo.outputPath('voice-needs-classification-dark.png') });
  });
});
