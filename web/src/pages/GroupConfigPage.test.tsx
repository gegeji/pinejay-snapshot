import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act } from '@testing-library/react';
import { groupCopyResources } from '../../../src/shared/i18n/group-copy';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import GroupConfigPage from './GroupConfigPage';
import type { GroupConfigView } from '../hooks/useGroupConfigs';
import { webI18n } from '../i18n';
import { message } from '../../../src/shared/i18n/messages';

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
        routes: {
          primary: { channel: 'codex-oauth', model: 'gpt-5.6-luna' },
        },
      },
      effort: null,
      imageTag: null,
      assistantName: null,
      maxMessagesPerPrompt: null,
      cliScope: 'group',
      skills: 'all',
      mcpServers: { nmem: { command: 'nmem', env: { TOKEN: '${NMEM_TOKEN}' } } },
      packagesApt: [],
      packagesNpm: [],
      additionalMounts: [{ hostPath: '/home/me/repo', containerPath: 'repo', readonly: false }],
      ...(over.container ?? {}),
    },
    flags: {
      skillUsageRetentionDays: 90,
      agentlyMailEnabled: false,
    },
    ...over,
  };
}

function stub(groups: GroupConfigView[]): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/runtime-board/group-configs') {
      return { ok: true, status: 200, json: async () => ({ groups }) } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }) as unknown as typeof fetch;
}

function RouteSnoop() {
  const location = useLocation();
  return <div data-testid="route">{location.pathname}</div>;
}

function ConfigRoute() {
  return (
    <>
      <Routes>
        <Route path="/groups/:id/config" element={<GroupConfigPage />} />
      </Routes>
      <RouteSnoop />
    </>
  );
}

function renderPage(groups: GroupConfigView[], entry = '/groups/g1/config') {
  stub(groups);
  render(
    <MemoryRouter initialEntries={[entry]}>
      <ConfigRoute />
    </MemoryRouter>,
  );
}

async function detailPanel(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('[data-group-config]')).not.toBeNull());
  return document.querySelector('[data-group-config]') as HTMLElement;
}

describe('GroupConfigPage form', () => {
  it('renders the selected group detail with agent-readable data-* attrs', async () => {
    renderPage([view()]);
    const panel = await detailPanel();
    expect(panel.getAttribute('data-group-id')).toBe('g1');
    expect(panel.getAttribute('data-has-config-row')).toBe('true');
  });

  it('selects the agent named by the path and links back to its detail page', async () => {
    renderPage([view(), view({ agentGroupId: 'g2', name: 'Agent Two' })], '/groups/g2/config');
    const panel = await detailPanel();
    expect(panel.getAttribute('data-group-id')).toBe('g2');
    expect(screen.getByRole('link', { name: 'Agent Two' })).toHaveAttribute('href', '/groups/g2');
    expect(screen.getByTestId('route')).toHaveTextContent('/groups/g2/config');
  });

  it('does not substitute another agent when the path names an unknown agent', async () => {
    renderPage([view()], '/groups/missing/config');
    expect(await screen.findByText('这个智能体不存在，或已被删除。')).toBeTruthy();
    expect(document.querySelector('[data-group-config]')).toBeNull();
  });

  it('shows MCP servers as semantic rows so ${VAR} placeholders are not resolved', async () => {
    renderPage([view()]);
    await detailPanel();
    const services = document.querySelector('[data-mcp-servers]') as HTMLElement;
    expect(within(services).getByText('启动命令')).toBeTruthy();
    expect(within(services).getByDisplayValue('TOKEN')).toBeTruthy();
    expect(within(services).getByDisplayValue('${NMEM_TOKEN}')).toBeTruthy();
    expect(services.textContent).not.toContain('{"nmem"');
  });

  it('renders each additional mount with a localized access mode', async () => {
    renderPage([view()]);
    await detailPanel();
    const mount = document.querySelector('[data-mount]') as HTMLElement;
    expect(within(mount).getByDisplayValue('/home/me/repo')).toBeTruthy();
    expect(within(mount).getByRole('button', { name: '读写' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('uses Chinese primary labels for operator-facing configuration fields', async () => {
    renderPage([view()]);
    await detailPanel();
    expect(screen.getAllByText('渠道').length).toBeGreaterThan(0);
    expect(screen.getByDisplayValue('gpt-5.6-luna')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Codex OAuth' })).toBeTruthy();
    expect(screen.getByText('单次消息上限')).toBeTruthy();
    expect(screen.queryByText('写入审批')).toBeNull();
    expect(screen.queryByText('技能管理')).toBeNull();
    expect(screen.queryByText('自动复盘')).toBeNull();
    expect(document.querySelector('[data-field="reviewForkEnabled"]')).toBeNull();
    expect(screen.queryByText('agent_provider')).toBeNull();
    expect(screen.queryByText('codex_model')).toBeNull();
    expect(screen.queryByText('maxMsgs/Prompt')).toBeNull();
  });

  it('is an editable form whose save stays disabled until a field changes', async () => {
    renderPage([view()]);
    await detailPanel();
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    expect(screen.getByText('没有未保存的改动')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'Agent Renamed' } });
    expect(save).toBeEnabled();
    expect(screen.getByText('有 1 项改动未保存')).toBeTruthy();
    expect(screen.getByText('原为 Agent One')).toBeTruthy();
    const edited = screen.getByRole('textbox', { name: '名称' });
    const classes = edited.parentElement!.className.split(/\s+/);
    expect(classes).not.toContain('border-accent');
    expect(classes).not.toContain('shadow-[inset_0_0_0_2px_var(--accent)]');
    const was = edited.closest('[data-field]')!.querySelector('[data-was]') as HTMLElement;
    expect(was).toHaveTextContent('原为 Agent One');
    expect(edited.compareDocumentPosition(was) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('flips a feature switch and marks the change in the save bar', async () => {
    renderPage([view()]);
    await detailPanel();
    const toggle = screen.getByRole('switch', { name: 'Agently 邮件' });
    const before = toggle.getAttribute('aria-checked');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).not.toBe(before);
    expect(screen.getByText('有 1 项改动未保存')).toBeTruthy();
    expect(screen.getByText(/^原为/)).toBeTruthy();
  });

  it('warns when the agent has no container_configs row yet', async () => {
    renderPage([view({ hasConfigRow: false })]);
    const panel = await detailPanel();
    expect(panel.getAttribute('data-has-config-row')).toBe('false');
    expect(screen.getByText(/尚无已保存的容器配置/)).toBeTruthy();
  });
});

function stubWithRebuild(
  groups: GroupConfigView[],
  rebuildResponses: Array<Partial<Response> & { json: () => Promise<unknown> }>,
): ReturnType<typeof vi.fn> {
  let call = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/runtime-board/group-configs' && (!init || init.method === undefined)) {
      return { ok: true, status: 200, json: async () => ({ groups }) } as Response;
    }
    if (url.includes('/rebuild') && init?.method === 'POST') {
      const res = rebuildResponses[Math.min(call, rebuildResponses.length - 1)];
      call += 1;
      return res as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('GroupConfigPage — 立即重建', () => {
  it('renders a 重建 button for the selected agent', async () => {
    renderPage([view()]);
    await detailPanel();
    expect(screen.getByRole('button', { name: /^重建容器$/ })).toBeTruthy();
  });

  it('probe → server-authored confirm summary → confirmed rebuild resends confirm:true and reports the stopped count', async () => {
    const fetchMock = stubWithRebuild(
      [view()],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({
            requiresConfirm: true,
            summary: '将重启智能体「Agent One」的运行中容器 — 它们会以保存后的配置重生。',
          }),
        },
        { ok: true, status: 200, json: async () => ({ ok: true, stoppedCount: 2 }) },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups/g1/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    await detailPanel();
    fireEvent.click(screen.getByRole('button', { name: /^重建容器$/ }));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByText('将重启智能体「Agent One」的运行中容器 — 它们会以保存后的配置重生。')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByText('重建“Agent One”的容器？')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' })).toHaveClass('btn-danger-solid');
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' })).not.toHaveClass(
      'btn-danger-solid',
    );

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));

    await waitFor(() => {
      const rebuildCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/rebuild'));
      expect(rebuildCalls).toHaveLength(2);
    });
    const rebuildCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/rebuild'));
    const probeBody = JSON.parse((rebuildCalls[0][1] as RequestInit).body as string);
    const confirmBody = JSON.parse((rebuildCalls[1][1] as RequestInit).body as string);
    expect(probeBody.confirm).toBeUndefined();
    expect(confirmBody.confirm).toBe(true);
    expect(confirmBody.opId).toBe(probeBody.opId);

    await waitFor(() => expect(document.querySelector('[data-rebuild-result]')).not.toBeNull());
    expect(document.querySelector('[data-rebuild-result]')!.textContent).toContain('已停止 2');
  });

  it('renders Host confirmation metadata in the selected locale while preserving the raw fallback and avoiding another POST', async () => {
    const rawSummary = 'Restart running container(s) for agent g1 — they respawn with the saved config.';
    const fetchMock = stubWithRebuild(
      [view()],
      [
        {
          ok: true,
          status: 200,
          json: async () => ({
            requiresConfirm: true,
            summary: rawSummary,
            summaryMessage: message('operation.confirm.groupRebuild', { group: 'g1' }),
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups/g1/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    await detailPanel();
    fireEvent.click(screen.getByRole('button', { name: '重建容器' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByRole('dialog').textContent).toContain('重启智能体 g1');

    await webI18n.changeLanguage('en');

    await waitFor(() =>
      expect(screen.getByRole('dialog').textContent).toContain('Restart running containers for agent g1'),
    );
    expect(screen.queryByText(rawSummary)).toBeNull();
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/rebuild'))).toHaveLength(1);
  });

  it('keeps a legacy confirmation summary raw when an older Host does not provide metadata', async () => {
    const rawSummary = '旧 Host 确认摘要';
    stubWithRebuild(
      [view()],
      [{ ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary: rawSummary }) }],
    );
    render(
      <MemoryRouter initialEntries={['/groups/g1/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    await detailPanel();
    fireEvent.click(screen.getByRole('button', { name: '重建容器' }));
    await waitFor(() => expect(screen.getByText(rawSummary)).toBeTruthy());
    await webI18n.changeLanguage('en');
    expect(screen.getByText(rawSummary)).toBeTruthy();
  });

  it.each([
    [0, '没有需要停止的运行中容器', 'had no live container to stop'],
    [1, '已停止 1 个运行中容器', 'running containers stopped: 1'],
    [2, '已停止 2 个运行中容器', 'running containers stopped: 2'],
  ])('uses the typed legacy result fallback for stoppedCount=%i', async (stoppedCount, expectedZh, expectedEn) => {
    const fetchMock = stubWithRebuild(
      [view()],
      [
        { ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary: '确认' }) },
        { ok: true, status: 200, json: async () => ({ ok: true, stoppedCount }) },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups/g1/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    await detailPanel();
    fireEvent.click(screen.getByRole('button', { name: '重建容器' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
    await waitFor(() => expect(document.querySelector('[data-rebuild-result]')!.textContent).toContain(expectedZh));
    await webI18n.changeLanguage('en');
    await waitFor(() => expect(document.querySelector('[data-rebuild-result]')!.textContent).toContain(expectedEn));
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/rebuild'))).toHaveLength(2);
  });

  it('prefers a Host result message reference over its raw summary', async () => {
    const rawResult = 'Host result summary remains available during a rolling deploy.';
    const fetchMock = stubWithRebuild(
      [view()],
      [
        { ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary: 'Confirm' }) },
        {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            stoppedCount: 2,
            summary: rawResult,
            summaryMessage: message('operation.result.groupRebuild', { group: 'g1', count: 2 }),
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups/g1/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    await detailPanel();
    fireEvent.click(screen.getByRole('button', { name: '重建容器' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
    await waitFor(() => expect(document.querySelector('[data-rebuild-result]')!.textContent).toContain('已停止 2'));
    expect(document.querySelector('[data-rebuild-result]')!.textContent).not.toContain(rawResult);
    await webI18n.changeLanguage('en');
    await waitFor(() =>
      expect(document.querySelector('[data-rebuild-result]')!.textContent).toContain('running containers stopped: 2'),
    );
    expect(fetchMock.mock.calls.filter((call) => String(call[0]).includes('/rebuild'))).toHaveLength(2);
  });

  it('preserves a raw result summary when an older or newer Host message key is unknown', async () => {
    const rawResult = 'Host result summary remains visible for an unknown compatibility key.';
    stubWithRebuild(
      [view()],
      [
        { ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary: 'Confirm' }) },
        {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            stoppedCount: 1,
            summary: rawResult,
            summaryMessage: { key: 'operation.result.unknownCompatibilityKey', params: {} },
          }),
        },
      ],
    );
    render(
      <MemoryRouter initialEntries={['/groups/g1/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    await detailPanel();
    fireEvent.click(screen.getByRole('button', { name: '重建容器' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重建' }));
    await waitFor(() => expect(document.querySelector('[data-rebuild-result]')!.textContent).toContain(rawResult));
  });

  it('updates configuration copy on locale change without refetching or resetting the selected agent', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/runtime-board/group-configs') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ groups: [view(), view({ agentGroupId: 'g2', name: 'Agent Two' })] }),
        } as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/groups/g2/config']}>
        <ConfigRoute />
      </MemoryRouter>,
    );
    const panel = await detailPanel();
    expect(panel.getAttribute('data-group-id')).toBe('g2');
    expect(screen.getByRole('heading', { name: '智能体配置' })).toBeTruthy();
    expect(screen.getByDisplayValue('${NMEM_TOKEN}')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'Edited' } });

    await webI18n.changeLanguage('en');

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Agent configuration' })).toBeTruthy());
    expect(document.querySelector('[data-group-config]')!.getAttribute('data-group-id')).toBe('g2');
    expect(screen.getByDisplayValue('${NMEM_TOKEN}')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Edited');
    expect(fetchMock.mock.calls.filter((call) => String(call[0]) === '/api/runtime-board/group-configs')).toHaveLength(
      1,
    );
  });
});

async function fourLanguageEngine() {
  const engine = i18next.createInstance();
  await engine.init({
    resources: groupCopyResources,
    lng: 'zh-CN',
    fallbackLng: false,
    supportedLngs: ['zh-CN', 'en', 'zh-HK', 'ja'],
    interpolation: { escapeValue: false },
  });
  return engine;
}

describe('GroupConfigPage four-language resource slice', () => {
  it('retains form values, an edit and an open rebuild confirmation across languages and preserves opId', async () => {
    const engine = await fourLanguageEngine();
    const summary = 'External confirmation <raw> ${UNCHANGED}';
    const fetchMock = stubWithRebuild(
      [view({ hasConfigRow: false })],
      [
        { ok: true, status: 200, json: async () => ({ requiresConfirm: true, summary }) },
        { ok: false, status: 503, json: async () => ({}) },
      ],
    );
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter initialEntries={['/groups/g1/config']}>
          <ConfigRoute />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await detailPanel();
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'Edited' } });
    fireEvent.click(screen.getByRole('button', { name: '重建容器' }));
    await screen.findByRole('dialog');
    const requests = fetchMock.mock.calls.length;
    for (const [locale, title, save, mail, was] of [
      ['zh-CN', '智能体配置', '保存', 'Agently 邮件', '原为 Agent One'],
      ['en', 'Agent configuration', 'Save', 'Agently mail', 'Was Agent One'],
      ['zh-HK', '智能體設定', '儲存', 'Agently 電郵', '原為 Agent One'],
      ['ja', 'エージェント設定', '保存', 'Agentlyメール', '変更前：Agent One'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('heading', { name: title, hidden: true })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: save, hidden: true })).toBeInTheDocument();
      expect(screen.getAllByText(mail).length).toBeGreaterThan(0);
      expect(screen.getByText(was)).toBeInTheDocument();
      expect(screen.getByRole('dialog')).toHaveTextContent(summary);
      expect(screen.getByDisplayValue('${NMEM_TOKEN}')).toBeInTheDocument();
      expect(screen.getByDisplayValue('/home/me/repo')).toBeInTheDocument();
      expect(screen.getByDisplayValue('Edited')).toBeInTheDocument();
      expect(fetchMock.mock.calls).toHaveLength(requests);
    }
    fireEvent.click(screen.getByRole('button', { name: '再構築' }));
    await waitFor(() => expect(document.querySelector('[data-rebuild-error]')).not.toBeNull());
    const writes = fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/rebuild'))
      .map((c) => JSON.parse(String(c[1]?.body)));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ opId: writes[0].opId, confirm: true });
    const after = fetchMock.mock.calls.length;
    for (const [locale, text] of [
      ['zh-CN', '重建失败：HTTP 503'],
      ['en', 'Rebuild failed: HTTP 503'],
      ['zh-HK', '重建失敗：HTTP 503'],
      ['ja', '再構築に失敗しました：HTTP 503'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(document.querySelector('[data-rebuild-error]')).toHaveTextContent(text);
      expect(fetchMock.mock.calls).toHaveLength(after);
    }
  });
});
