import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import GroupConfigPage from './GroupConfigPage';
import type { GroupConfigView } from '../hooks/useGroupConfigs';
import { webI18n } from '../i18n';

afterEach(async () => {
  vi.restoreAllMocks();
  await webI18n.changeLanguage('zh-CN');
});

function view(over: Partial<GroupConfigView> = {}): GroupConfigView {
  return {
    agentGroupId: 'g1',
    name: 'Agent One',
    folder: 'group_one',
    hasConfigRow: true,
    updatedAt: '2026-07-02T00:00:00.000Z',
    container: {
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: { primary: { channel: 'codex-oauth', model: 'gpt-5.6-terra' } },
      },
      effort: 'high',
      imageTag: null,
      assistantName: null,
      maxMessagesPerPrompt: 20,
      cliScope: 'group',
      skills: 'all',
      mcpServers: { nmem: { command: 'nmem', env: { NMEM_TOKEN: '<redacted>' } } },
      packagesApt: [],
      packagesNpm: [],
      additionalMounts: [],
      ...(over.container ?? {}),
    },
    flags: {
      skillUsageRetentionDays: 30,
      agentlyMailEnabled: false,
    },
    ...over,
  };
}

const REVISION_13 = { id: 'rev-13', number: 13, savedAt: '2026-09-14T14:31:00.000Z', savedBy: 'operator' };

type Reply = { status: number; body: unknown };

function host(opts: { lists: GroupConfigView[][]; revisions: unknown[]; saves: Reply[] }) {
  let listCall = 0;
  let detailCall = 0;
  let saveCall = 0;
  const posts: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const reply = (status: number, body: unknown) =>
      ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
    if (url === '/api/runtime-board/group-configs') {
      const groups = opts.lists[Math.min(listCall, opts.lists.length - 1)];
      listCall += 1;
      return reply(200, {
        groups,
        outlets: [
          { id: 'anthropic', protocolFamily: 'anthropic' },
          { id: 'codex-main', protocolFamily: 'openai' },
        ],
      });
    }
    if (url === '/api/runtime-board/group-configs/g1' && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const next = opts.saves[Math.min(saveCall, opts.saves.length - 1)];
      saveCall += 1;
      return reply(next.status, next.body);
    }
    if (url === '/api/runtime-board/group-configs/g1') {
      const revision = opts.revisions[Math.min(detailCall, opts.revisions.length - 1)];
      detailCall += 1;
      return reply(200, { ...opts.lists[0][0], revision });
    }
    return reply(404, {});
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { posts };
}

async function renderPage() {
  render(
    <MemoryRouter initialEntries={['/groups/g1/config']}>
      <Routes>
        <Route path="/groups/:id/config" element={<GroupConfigPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(document.querySelector('[data-group-config]')).not.toBeNull());
  await waitFor(() => expect(document.querySelector('[data-revision-line]')).toHaveTextContent('修订 13'));
}

const modelInput = () => screen.getByRole('combobox', { name: '路由 primary 的模型' });
const saveButton = () => screen.getByRole('button', { name: '保存' });

describe('GroupConfigPage save flow', () => {
  it('sends only the changed fields with the loaded revision and reports the new revision', async () => {
    const saved = view({
      container: {
        ...view().container,
        effort: 'xhigh',
      },
    });
    const { posts } = host({
      lists: [[view()], [saved]],
      revisions: [REVISION_13, { ...REVISION_13, id: 'rev-14', number: 14 }],
      saves: [{ status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-14', revisionNumber: 14 } }],
    });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'xhigh' }));
    expect(screen.getByText('原为 high')).toBeTruthy();
    expect(screen.getByText('推理强度', { selector: '[data-save-bar] span' })).toBeTruthy();
    fireEvent.click(saveButton());

    await screen.findByText('已保存，重建容器后生效。');
    expect(posts).toHaveLength(1);
    expect(posts[0].config).toEqual({ effort: 'xhigh' });
    expect(posts[0].expectedRevisionId).toBe('rev-13');
    expect(posts[0]).not.toHaveProperty('confirm');
    const toast = document.querySelector('[data-save-result="saved"]') as HTMLElement;
    expect(toast.className).toContain('bg-positive-soft');
    expect(toast.closest('[data-save-region]')).toBeNull();
    expect(document.querySelector('[data-save-bar]')).toHaveTextContent('没有未保存的改动');
    expect(document.querySelector('[data-save-bar] .bg-positive')).not.toBeNull();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(document.querySelector('[data-revision-line]')).toHaveTextContent('修订 14');
  });

  it('asks to confirm a sensitive change, lists only those changes, and resends with the same opId', async () => {
    const { posts } = host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [
        {
          status: 200,
          body: {
            requiresConfirm: true,
            summary: '切换运行时',
            opId: 'ignored',
            changes: [{ kind: 'route-channel', target: 'primary', before: 'codex-oauth', after: 'claude-oauth' }],
          },
        },
        { status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-14', revisionNumber: 14 } },
      ],
    });
    await renderPage();
    fireEvent.change(screen.getByRole('combobox', { name: '路由 primary 的渠道' }), {
      target: { value: 'claude-oauth' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'xhigh' }));
    fireEvent.click(saveButton());

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('保存 2 项改动？')).toBeTruthy();
    expect(within(dialog).getByText('primary 渠道')).toBeTruthy();
    expect(within(dialog).getByText('Codex OAuth')).toBeTruthy();
    expect(within(dialog).getByText('Claude OAuth')).toBeTruthy();
    expect(within(dialog).getByText(/钉在这条路由上的会话也一起换/)).toBeTruthy();
    expect(within(dialog).getByText('推理强度')).toBeTruthy();
    expect(within(dialog).getByText('high')).toBeTruthy();
    expect(within(dialog).getByText('xhigh')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认保存' }));

    await screen.findByText('已保存，重建容器后生效。');
    expect(posts).toHaveLength(2);
    expect(posts[1].confirm).toBe(true);
    expect(posts[1].opId).toBe(posts[0].opId);
    expect(posts[1].config).toEqual(posts[0].config);
  });

  it('offers the outlets of the API key channel family and requires one', async () => {
    host({ lists: [[view()]], revisions: [REVISION_13], saves: [] });
    await renderPage();
    fireEvent.change(screen.getByRole('combobox', { name: '路由 primary 的渠道' }), {
      target: { value: 'codex-api-key' },
    });
    const outlet = screen.getByRole('combobox', { name: '路由 primary 的出口' });
    const options = within(outlet)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options).toEqual(['选择出口', 'codex-main']);
    expect(screen.getByText('API key 渠道要选一个出口')).toBeTruthy();
    expect(saveButton()).toBeDisabled();

    fireEvent.change(outlet, { target: { value: 'codex-main' } });
    expect(screen.queryByText('API key 渠道要选一个出口')).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: '路由 primary 的渠道' }), {
      target: { value: 'codex-oauth' },
    });
    expect(screen.queryByRole('combobox', { name: '路由 primary 的出口' })).toBeNull();
    expect(screen.getAllByText('不用出口').length).toBeGreaterThan(0);
  });

  it('keeps edits on a revision conflict and re-bases on the newer revision without overwriting it', async () => {
    const theirs = view({ name: 'Renamed Elsewhere' });
    const { posts } = host({
      lists: [[view()], [theirs]],
      revisions: [REVISION_13, { ...REVISION_13, id: 'rev-14', number: 14, savedBy: 'someone' }],
      saves: [
        { status: 409, body: { ok: false, error: 'revision_conflict', currentRevisionId: 'rev-14' } },
        { status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-15', revisionNumber: 15 } },
      ],
    });
    await renderPage();
    fireEvent.change(modelInput(), { target: { value: 'gpt-5.6-sol' } });
    fireEvent.click(saveButton());

    await screen.findByText('保存失败：配置已被别人改过');
    expect(document.querySelector('[data-save-result="conflict"]')).toHaveTextContent(
      /someone 在 .+ 保存了修订 14，你的修改基于修订 13。/,
    );
    expect(document.querySelector('[data-save-result="conflict"]')!.closest('[data-save-region]')).not.toBeNull();
    expect(modelInput()).toHaveValue('gpt-5.6-sol');
    fireEvent.click(screen.getByRole('button', { name: '查看差异' }));

    await screen.findByText('已载入最新配置');
    expect(document.querySelector('[data-save-result="rebased"]')).toHaveTextContent('对方改了：名称');
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('Renamed Elsewhere');
    expect(modelInput()).toHaveValue('gpt-5.6-sol');
    fireEvent.click(saveButton());

    await screen.findByText('已保存，重建容器后生效。');
    expect(posts[1].expectedRevisionId).toBe('rev-14');
    expect(Object.keys(posts[1].config as object)).toEqual(['runtimeRoutes']);
  });

  it("overwrites after a conflict: only the operator's own edits go out, against the newer revision", async () => {
    const theirs = view({ name: 'Renamed Elsewhere' });
    const { posts } = host({
      lists: [[view()], [theirs]],
      revisions: [REVISION_13, { ...REVISION_13, id: 'rev-14', number: 14, savedBy: 'someone' }],
      saves: [
        { status: 409, body: { ok: false, error: 'revision_conflict', currentRevisionId: 'rev-14' } },
        { status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-15', revisionNumber: 15 } },
      ],
    });
    await renderPage();
    fireEvent.change(modelInput(), { target: { value: 'gpt-5.6-sol' } });
    fireEvent.click(saveButton());
    await screen.findByText('保存失败：配置已被别人改过');

    fireEvent.click(screen.getByRole('button', { name: '覆盖保存' }));

    await screen.findByText('已保存，重建容器后生效。');
    expect(posts).toHaveLength(2);
    expect(posts[1].expectedRevisionId).toBe('rev-14');
    expect(Object.keys(posts[1].config as object)).toEqual(['runtimeRoutes']);
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('Renamed Elsewhere');
  });

  it('still asks to confirm a sensitive change when saving over a conflict', async () => {
    const theirs = view({ name: 'Renamed Elsewhere' });
    const { posts } = host({
      lists: [[view()], [theirs]],
      revisions: [REVISION_13, { ...REVISION_13, id: 'rev-14', number: 14, savedBy: 'someone' }],
      saves: [
        { status: 409, body: { ok: false, error: 'revision_conflict', currentRevisionId: 'rev-14' } },
        {
          status: 200,
          body: {
            requiresConfirm: true,
            summary: '切换运行时',
            opId: 'ignored',
            changes: [{ kind: 'route-channel', target: 'primary', before: 'codex-oauth', after: 'claude-oauth' }],
          },
        },
        { status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-15', revisionNumber: 15 } },
      ],
    });
    await renderPage();
    fireEvent.change(screen.getByRole('combobox', { name: '路由 primary 的渠道' }), {
      target: { value: 'claude-oauth' },
    });
    fireEvent.click(saveButton());
    await screen.findByText('保存失败：配置已被别人改过');

    fireEvent.click(screen.getByRole('button', { name: '覆盖保存' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('primary 渠道')).toBeTruthy();
    expect(posts).toHaveLength(2);
    expect(posts[1].expectedRevisionId).toBe('rev-14');
    expect(posts[1].confirm).toBeUndefined();
    fireEvent.click(within(dialog).getByRole('button', { name: '确认保存' }));

    await screen.findByText('已保存，重建容器后生效。');
    expect(posts).toHaveLength(3);
    expect(posts[2].confirm).toBe(true);
    expect(posts[2].opId).toBe(posts[1].opId);
  });

  it('shows no skill curation controls and saves the retention days alone', async () => {
    const { posts } = host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [{ status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-14', revisionNumber: 14 } }],
    });
    await renderPage();
    for (const field of ['curatorEnabled', 'curatorCron', 'curatorDropAgeDays', 'reviewForkEnabled']) {
      expect(document.querySelector(`[data-field="${field}"]`)).toBeNull();
    }
    expect(screen.queryByText(/技能整理/)).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: '技能记录保留天数' }), { target: { value: '45' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].config).toEqual({ skillUsageRetentionDays: 45 });
  });

  it('saves effort null when the default segment is picked, and selects it for an unset configuration', async () => {
    const { posts } = host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [{ status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-14', revisionNumber: 14 } }],
    });
    await renderPage();
    expect(screen.getByRole('button', { name: 'high' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '默认' }));
    expect(screen.getByRole('button', { name: '默认' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(saveButton());
    await screen.findByText('已保存，重建容器后生效。');
    expect((posts[0].config as Record<string, unknown>).effort).toBeNull();
  });

  it('shows the default segment selected when the loaded configuration has no effort', async () => {
    host({
      lists: [[view({ container: { ...view().container, effort: null } })]],
      revisions: [REVISION_13],
      saves: [],
    });
    await renderPage();
    expect(screen.getByRole('button', { name: '默认' })).toHaveAttribute('aria-pressed', 'true');
  });

  it("drops the operator's edits on a conflict when asked, and takes the newer revision as the page", async () => {
    const theirs = view({ name: 'Renamed Elsewhere' });
    const { posts } = host({
      lists: [[view()], [theirs]],
      revisions: [REVISION_13, { ...REVISION_13, id: 'rev-14', number: 14, savedBy: 'someone' }],
      saves: [{ status: 409, body: { ok: false, error: 'revision_conflict', currentRevisionId: 'rev-14' } }],
    });
    await renderPage();
    fireEvent.change(modelInput(), { target: { value: 'gpt-5.6-sol' } });
    fireEvent.click(saveButton());
    await screen.findByText('保存失败：配置已被别人改过');

    fireEvent.click(screen.getByRole('button', { name: '放弃我的修改' }));

    await waitFor(() => expect(document.querySelector('[data-save-result="conflict"]')).toBeNull());
    expect(modelInput()).toHaveValue('gpt-5.6-terra');
    expect(screen.getByRole('textbox', { name: '名称' })).toHaveValue('Renamed Elsewhere');
    expect(document.querySelector('[data-save-bar]')).toHaveTextContent('没有未保存的改动');
    expect(posts).toHaveLength(1);
  });

  it('puts an endpoint rejection under the named field and keeps the configuration unchanged', async () => {
    host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [
        {
          status: 400,
          body: {
            ok: false,
            error: 'mount rejected: path is outside the allowlist',
            field: 'additionalMounts.0.hostPath',
          },
        },
      ],
    });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: '添加挂载' }));
    fireEvent.change(screen.getByRole('textbox', { name: '主机路径' }), { target: { value: '~/.ssh' } });
    fireEvent.click(saveButton());

    await screen.findByText('没有保存，配置保持原样');
    const mount = document.querySelector('[data-mount]') as HTMLElement;
    expect(within(mount).getByRole('alert')).toHaveTextContent('mount rejected: path is outside the allowlist');
    expect(screen.getByText('已滚动到出错的字段。')).toBeTruthy();
  });

  it('lands a rejection of a nested key on the closest anchored row', async () => {
    host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [
        {
          status: 400,
          body: {
            ok: false,
            error: "Runtime route 'primary' auth mode must be oauth or api-key",
            field: 'runtimeRoutes.routes.primary.auth.mode',
          },
        },
      ],
    });
    await renderPage();
    fireEvent.change(modelInput(), { target: { value: 'gpt-5.6-sol' } });
    fireEvent.click(saveButton());
    await screen.findByText('已滚动到出错的字段。');
    const row = document.querySelector('[data-route="primary"]') as HTMLElement;
    expect(within(row).getByRole('alert')).toHaveTextContent(
      "Runtime route 'primary' auth mode must be oauth or api-key",
    );
  });

  it('blocks saving while a client-side check fails', async () => {
    const { posts } = host({ lists: [[view()]], revisions: [REVISION_13], saves: [] });
    await renderPage();
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: ' ' } });
    expect(screen.getByText('必填')).toBeTruthy();
    expect(screen.getByText('1 处需要修正')).toBeTruthy();
    expect(saveButton()).toBeDisabled();
    expect(posts).toHaveLength(0);
  });

  it('shows a saved secret as hidden, sends it back unchanged, and refuses a new plain value', async () => {
    const { posts } = host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [{ status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-14', revisionNumber: 14 } }],
    });
    await renderPage();
    const services = document.querySelector('[data-mcp-servers]') as HTMLElement;
    expect(within(services).getByText('已保存的值（隐藏）')).toBeTruthy();
    expect(services.textContent).not.toContain('<redacted>');

    fireEvent.click(within(services).getByRole('button', { name: '添加一项' }));
    const names = within(services).getAllByRole('textbox', { name: '变量名' });
    fireEvent.change(names[names.length - 1], { target: { value: 'API_KEY' } });
    fireEvent.change(within(services).getByRole('textbox', { name: 'API_KEY 的值' }), {
      target: { value: 'sk-plain' },
    });
    expect(within(services).getByText('请写成 ${VAR} 引用，不要填写明文')).toBeTruthy();
    expect(saveButton()).toBeDisabled();

    fireEvent.change(within(services).getByRole('textbox', { name: 'API_KEY 的值' }), {
      target: { value: '${API_KEY}' },
    });
    fireEvent.click(saveButton());
    await screen.findByText('已保存，重建容器后生效。');
    expect(posts[0].config).toEqual({
      mcpServers: { nmem: { command: 'nmem', env: { NMEM_TOKEN: '<redacted>', API_KEY: '${API_KEY}' } } },
    });
  });

  it('says the revision is unchanged when the save produced none, and uses the revision carried by the list', async () => {
    const withRevision = (v: GroupConfigView) => ({ ...v, revision: REVISION_13 });
    const { posts } = host({
      lists: [[withRevision(view())], [withRevision(view({ name: 'Agent Renamed' }))]],
      revisions: [{ ...REVISION_13, id: 'stale' }],
      saves: [{ status: 200, body: { ok: true, effective: 'next-spawn', revisionId: 'rev-13', revisionNumber: 13 } }],
    });
    await renderPage();
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'Agent Renamed' } });
    fireEvent.click(saveButton());
    await screen.findByText('已保存，当前修订仍是 13');
    expect(posts[0]).toMatchObject({ config: { name: 'Agent Renamed' }, expectedRevisionId: 'rev-13' });
  });

  it('lists an MCP change by service name when the endpoint gives no before and after', async () => {
    host({
      lists: [[view()]],
      revisions: [REVISION_13],
      saves: [
        {
          status: 200,
          body: { requiresConfirm: true, summary: '', opId: 'x', changes: [{ kind: 'mcp-changed', target: 'nmem' }] },
        },
      ],
    });
    await renderPage();
    const services = document.querySelector('[data-mcp-servers]') as HTMLElement;
    fireEvent.change(within(services).getByRole('textbox', { name: '启动命令' }), { target: { value: 'nmem-next' } });
    fireEvent.click(saveButton());
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('修改 MCP 服务 nmem')).toBeTruthy();
    expect(dialog.querySelector('[data-confirm-change="mcp-changed"] .line-through')).toBeNull();
    expect(within(dialog).queryByText(/另有/)).toBeNull();
  });

  it('asks before leaving through the back link with unsaved changes', async () => {
    host({ lists: [[view()]], revisions: [REVISION_13], saves: [] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'xhigh' }));
    fireEvent.click(screen.getByRole('link', { name: 'Agent One' }));
    expect(confirm).toHaveBeenCalledWith('有未保存的改动，确定离开吗？');
    expect(document.querySelector('[data-group-config]')).not.toBeNull();
  });
});
