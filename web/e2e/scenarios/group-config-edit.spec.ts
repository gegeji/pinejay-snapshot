import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { E2E_BASE } from '../helpers/port';

const HOME = process.env.RUNTIME_BOARD_E2E_HOME ?? resolve(tmpdir(), 'pinejay-e2e-home');
const ALLOWED_ROOT = resolve(HOME, 'mount-root');
const ALLOWED_MOUNT = resolve(ALLOWED_ROOT, 'interviews');
const BLOCKED_MOUNT = resolve(HOME, 'outside-allowlist');

const BASE = E2E_BASE;
const SHOTS = process.env.GROUP_CONFIG_SHOTS_DIR;

test.beforeAll(() => {
  mkdirSync(ALLOWED_MOUNT, { recursive: true });
  mkdirSync(BLOCKED_MOUNT, { recursive: true });
  const configDir = resolve(HOME, '.config', 'nanoclaw');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    resolve(configDir, 'mount-allowlist.json'),
    JSON.stringify({ allowedRoots: [{ path: ALLOWED_ROOT, readOnly: true }], blockedPatterns: [] }),
  );
});

let seq = 0;
async function seedGroup(request: APIRequestContext): Promise<string> {
  seq += 1;
  const id = `e2e_cfg_${Date.now().toString(36)}_${seq}`;
  const res = await request.post(`${BASE}/__test/seed-group`, {
    data: { id, name: `Config Group ${seq}`, folder: id, runtime: 'codex', model: 'gpt-5.6-terra', effort: 'high' },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return id;
}

function loopbackToken(): string {
  const value = process.env.RUNTIME_BOARD_E2E_LOOPBACK_TOKEN;
  if (!value) throw new Error('RUNTIME_BOARD_E2E_LOOPBACK_TOKEN is not set');
  return value;
}

interface SavedView {
  container: {
    effort: string | null;
    runtimeRoutes: { defaultRoute: string; routes: Record<string, { channel: string; model: string }> } | null;
    additionalMounts: Array<{ hostPath: string; containerPath: string; readonly: boolean }>;
  };
  flags: { agentlyMailEnabled: boolean };
  revision: { id: string | null; number: number | null };
}

async function readConfig(page: Page, id: string): Promise<SavedView> {
  const res = await page.request.get(`${BASE}/api/runtime-board/group-configs/${id}`, {
    headers: { 'X-NanoClaw-Loopback-Token': loopbackToken() },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as SavedView;
}

async function openEditor(page: Page, id: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/runtime/groups/${id}/config`);
  await expect(page.locator('[data-group-config-editor]')).toBeVisible();
}

const save = (page: Page) => page.locator('[data-save-bar]').getByRole('button', { name: '保存', exact: true });

test.describe('group configuration editor', () => {
  test('saves effort and the default route model as one new revision', async ({ page, request }) => {
    const id = await seedGroup(request);
    await openEditor(page, id);
    const before = await readConfig(page, id);
    if (SHOTS) await page.screenshot({ path: resolve(SHOTS, 'e2e-1-loaded.png'), fullPage: true });

    await page.getByRole('button', { name: 'xhigh', exact: true }).click();
    await page.getByRole('combobox', { name: '路由 primary 的模型' }).fill('gpt-5.6-sol');
    await expect(page.getByText('原为 high')).toBeVisible();
    await save(page).click();

    const banner = page.locator('[data-save-result="saved"]');
    await expect(banner).toBeVisible();
    const after = await readConfig(page, id);
    expect(after.container.effort).toBe('xhigh');
    expect(after.container.runtimeRoutes?.routes.primary.model).toBe('gpt-5.6-sol');
    expect(after.revision.id).not.toBeNull();
    expect(after.revision.id).not.toBe(before.revision.id);
    await expect(banner).toContainText('已保存，重建容器后生效');
    if (SHOTS) await page.screenshot({ path: resolve(SHOTS, 'e2e-3-saved.png'), fullPage: true });
  });

  test('confirms a channel switch and a new mount, listing every change', async ({ page, request }) => {
    const id = await seedGroup(request);
    await openEditor(page, id);

    await page.getByRole('combobox', { name: '路由 primary 的渠道' }).selectOption('claude-oauth');
    await page.getByRole('combobox', { name: '路由 primary 的模型' }).fill('claude-sonnet-4-6');
    await page.getByRole('button', { name: 'xhigh', exact: true }).click();
    await page.getByRole('button', { name: '添加挂载' }).click();
    await page.getByRole('textbox', { name: '主机路径' }).last().fill(ALLOWED_MOUNT);
    await save(page).click();

    const dialog = page.locator('[data-save-confirm]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('primary 渠道');
    await expect(dialog).toContainText(ALLOWED_MOUNT);
    await expect(dialog).toContainText('推理强度');
    if (SHOTS) await page.screenshot({ path: resolve(SHOTS, 'e2e-2-confirm.png'), fullPage: true });
    await dialog.locator('[data-confirm-save]').click();

    await expect(page.locator('[data-save-result="saved"]')).toBeVisible();
    const after = await readConfig(page, id);
    expect(after.container.runtimeRoutes?.routes.primary.channel).toBe('claude-oauth');
    expect(after.container.additionalMounts.map((m) => m.hostPath)).toEqual([ALLOWED_MOUNT]);
    expect(after.container.effort).toBe('xhigh');
  });

  test('a mount outside the allowlist is refused under that field', async ({ page, request }) => {
    const id = await seedGroup(request);
    await openEditor(page, id);
    const before = await readConfig(page, id);

    await page.getByRole('button', { name: '添加挂载' }).click();
    await page.getByRole('textbox', { name: '主机路径' }).last().fill(BLOCKED_MOUNT);
    await save(page).click();
    const dialog = page.locator('[data-save-confirm]');
    if (await dialog.isVisible().catch(() => false)) await dialog.locator('[data-confirm-save]').click();

    await expect(page.getByText('没有保存，配置保持原样')).toBeVisible();
    const mount = page.locator('[data-mount]').last();
    await expect(mount.getByRole('alert')).toContainText('mount rejected');
    const after = await readConfig(page, id);
    expect(after.container.additionalMounts).toEqual([]);
    expect(after.revision.id).toBe(before.revision.id);
  });

  test('a save made elsewhere after load is reported as a conflict and keeps local edits', async ({
    page,
    request,
  }) => {
    const id = await seedGroup(request);
    await openEditor(page, id);
    const loaded = await readConfig(page, id);

    const other = await page.request.post(`${BASE}/api/runtime-board/group-configs/${id}`, {
      headers: { 'X-NanoClaw-Loopback-Token': loopbackToken(), 'content-type': 'application/json' },
      data: { config: { effort: 'low' }, expectedRevisionId: loaded.revision.id },
    });
    expect(other.ok(), await other.text()).toBeTruthy();

    await page.getByRole('button', { name: 'max', exact: true }).click();
    await save(page).click();
    await expect(page.getByText('保存失败：配置已被别人改过')).toBeVisible();
    await expect(page.getByRole('button', { name: 'max', exact: true })).toHaveAttribute('aria-pressed', 'true');
    const after = await readConfig(page, id);
    expect(after.container.effort).toBe('low');
  });

  test('a flag-only save keeps the current revision', async ({ page, request }) => {
    const id = await seedGroup(request);
    await openEditor(page, id);
    const before = await readConfig(page, id);

    await page.getByRole('switch', { name: 'Agently 邮件' }).click();
    await save(page).click();
    await expect(page.locator('[data-save-result]')).toBeVisible();
    const after = await readConfig(page, id);
    expect(after.flags.agentlyMailEnabled).toBe(!before.flags.agentlyMailEnabled);
    expect(after.revision.id).toBe(before.revision.id);
    if (before.revision.number !== null) {
      await expect(page.locator('[data-save-result]')).toContainText(`当前修订仍是 ${before.revision.number}`);
    } else {
      await expect(page.locator('[data-save-result]')).toContainText('已保存');
    }
  });
});
