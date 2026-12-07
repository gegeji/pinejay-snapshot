import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { developmentCopyResources } from '../../../src/shared/i18n/development-copy';
import { commonControlsResources } from '../../../src/shared/i18n/resources';
import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import { renderMessage } from '../../../src/shared/i18n/render';
import { message } from '../../../src/shared/i18n/messages';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import DevelopmentPage, { DevelopmentDetailPage } from './DevelopmentPage';
import { SessionProvider } from '../lib/session-context';
import type { WorkItemDetail, WorkItem, WorkItemListEntry } from '../../../src/extensions/development/types';
import { statusStage } from '../../../src/extensions/development/stages';
import type { GroupRow, GroupedView } from '../../../src/extensions/development/groups';

afterEach(() => vi.restoreAllMocks());
const item: WorkItem = {
  id: 'DEV-1',
  title: '接收消息失败',
  kind: 'bug',
  status: 'ready',
  module: '消息接收',
  purpose: '保存消息后交给 Agent',
  impact: '用户发出消息却未得到处理',
  description: '保存失败后没有重试',
  acceptance: [{ id: 'c1', text: '收到消息并保存', check: 'code', state: 'open' }],
  dependencies: [],
  sources: ['docs/design/example.md'],
  authorizedBy: 'owner',
  priority: 1,
  reason: null,
  createdAt: '2026-09-10T00:00:00Z',
  updatedAt: '2026-09-10T00:00:00Z',
  testPaths: [],
  revision: null,
  integratedRevision: null,
};
function listed(entry: Partial<WorkItemListEntry> & Pick<WorkItem, 'status'>, extra: Partial<WorkItemListEntry> = {}) {
  return { ...item, ...entry, stage: statusStage(entry.status, false), ...extra };
}
function respond(body: unknown) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => body } as Response);
}
function renderDetail() {
  render(
    <MemoryRouter initialEntries={['/development/DEV-1']}>
      <Routes>
        <Route path="/development/:id" element={<DevelopmentDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function localizedView(detail = false) {
  const locales = ['en', 'zh-CN', 'zh-HK', 'ja'] as const;
  const resources = Object.fromEntries(
    locales.map((locale) => [
      locale,
      {
        translation: {
          ...developmentCopyResources[locale].translation,
          ...commonControlsResources[locale].translation,
          ...productErrorResources[locale].translation,
        },
      },
    ]),
  );
  const instance = i18next.createInstance();
  await instance.init({
    resources,
    lng: 'en',
    fallbackLng: false,
    supportedLngs: [...locales],
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={instance}>
      <MemoryRouter initialEntries={[detail ? '/development/DEV-1' : '/development?view=list']}>
        <Routes>
          <Route path="/development" element={<DevelopmentPage />} />
          <Route path="/development/:id" element={<DevelopmentDetailPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  return { instance, locales };
}

describe('development four-language state', () => {
  it('retains search, filtered tab and the expanded list without fetching on language changes', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () =>
        Array.from({ length: 75 }, (_, i) => listed({ ...item, id: `DEV-${i}`, title: `Original item ${i}` })),
    } as Response);
    const { instance, locales } = await localizedView();
    await screen.findByText('Original item 0');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Original' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'bug' } });
    fireEvent.click(screen.getByRole('tab', { name: /^To do/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Show 25 more/ }));
    for (const locale of locales) {
      await act(async () => {
        await instance.changeLanguage(locale);
      });
      expect(screen.getByRole('searchbox')).toHaveValue('Original');
      expect(screen.getByRole('combobox')).toHaveValue('bug');
      expect(
        screen.getByRole('tab', {
          name: new RegExp('^' + renderMessage(instance, message('development.stage.todo', {}))),
        }),
      ).toHaveAttribute('aria-selected', 'true');
      expect(document.querySelectorAll('[data-item-id]')).toHaveLength(75);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps the open source and selected report while persisted and source errors change language', async () => {
    const failure = productFailure('development_report_archive_missing_source_id', {});
    const sourceFailure = productFailure('development_source_archived', {});
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).endsWith('/sources/0')
              ? {
                  error: 'opaque legacy source error',
                  errorCode: sourceFailure.code,
                  errorMessage: sourceFailure.message,
                  resolver: 'docs/README.md',
                }
              : {
                  item,
                  executions: [
                    {
                      id: 'exec-original',
                      role: 'implementation',
                      agent: 'Original agent',
                      status: 'completed',
                      startedAt: item.createdAt,
                      finishedAt: item.updatedAt,
                      archive: { status: 'pending', error: 'original archive diagnostic', reference: null, failure },
                      report: {
                        summary: 'Original report',
                        changes: ['Original change'],
                        evidence: [],
                        remaining: [],
                        revision: 'original-revision',
                        usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
                      },
                    },
                  ],
                },
        }) as Response,
    );
    const { instance, locales } = await localizedView(true);
    await screen.findAllByText('Original report');
    fireEvent.click(document.querySelector('[data-source-index="0"]')!);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('docs/README.md');
    for (const locale of locales) {
      await act(async () => {
        await instance.changeLanguage(locale);
      });
      expect(screen.getByRole('dialog')).toBe(dialog);
      expect(within(dialog).getByText(renderMessage(instance, sourceFailure.message))).toBeInTheDocument();
      expect(screen.getByText(renderMessage(instance, failure.message))).toBeInTheDocument();
      expect(screen.getAllByText('Original report').length).toBeGreaterThan(0);
      expect(screen.queryByText('opaque legacy source error')).toBeNull();
      expect(screen.queryByText('original archive diagnostic')).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(3);
    }
  });

  it('renders an already received typed list failure without re-requesting or embedding raw diagnostics', async () => {
    const failure = productFailure('development_list_read_failed', {});
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'opaque internal error', errorCode: failure.code, errorMessage: failure.message }),
    } as Response);
    const { instance, locales } = await localizedView();
    await screen.findByText(renderMessage(instance, failure.message));
    for (const locale of locales) {
      await act(async () => {
        await instance.changeLanguage(locale);
      });
      expect(screen.getByText(renderMessage(instance, failure.message))).toBeInTheDocument();
      expect(screen.queryByText(/opaque internal error/)).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
});

describe('development items', () => {
  it('opens a local source in the drawer, shows the archive resolver for a missing one, and never requests a non-local source', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).endsWith('/sources/0')
              ? { markdown: '# Message design\nKeep the original message.' }
              : String(url).endsWith('/sources/1')
                ? { error: 'source missing', resolver: 'docs/README.md' }
                : {
                    item: { ...item, sources: ['docs/design/message.md', 'docs/old.md', '用户本轮要求'] },
                    executions: [],
                  },
        }) as Response,
    );
    renderDetail();
    expect(await screen.findByText('“用户本轮要求”')).toBeInTheDocument();
    expect(screen.getByText('不是本地文档，无法打开')).toBeInTheDocument();

    fireEvent.click(document.querySelector('[data-source-index="0"]')!);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('设计文档')).toBeInTheDocument();
    const body = await within(drawer).findByText(/Keep the original message/);
    expect(body.tagName).not.toBe('PRE');
    expect(within(drawer).getByRole('heading', { name: 'Message design' })).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/sources/1'), expect.anything());

    fireEvent.click(within(drawer).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(document.querySelector('[data-source-index="1"]')!);
    expect(await screen.findByText('docs/README.md')).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/sources/2'), expect.anything());
  });

  it('also treats a docs/proposals source as a design document', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).endsWith('/sources/0')
              ? { markdown: '# Proposal draft' }
              : { item: { ...item, sources: ['docs/proposals/topic.md'] }, executions: [] },
        }) as Response,
    );
    renderDetail();
    expect(await screen.findByRole('heading', { name: item.title })).toBeInTheDocument();
    fireEvent.click(document.querySelector('[data-source-index="0"]')!);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('设计文档')).toBeInTheDocument();
  });

  it('lists six open stages then done and withdrawn, opens to do, and totals the open stages', async () => {
    respond([
      listed(item),
      listed({ ...item, id: 'DEV-2', title: '已处理的故障', status: 'done' }),
      listed({ ...item, id: 'DEV-3', title: '实现中的技术债', kind: 'debt', status: 'ready' }, { flags: ['running'] }),
      listed({ ...item, id: 'DEV-4', title: '待分诊的问题', status: 'proposed' }),
      listed({ ...item, id: 'DEV-5', title: '搁置的想法', status: 'deferred' }),
      listed({ ...item, id: 'DEV-6', title: '等验收的修复', status: 'awaiting-verification' }, { flags: ['running'] }),
      listed({ ...item, id: 'DEV-7', title: '等合入的功能', status: 'awaiting-integration' }),
      listed({ ...item, id: 'DEV-8', title: '上线后核对', status: 'follow-up' }),
      listed({ ...item, id: 'DEV-9', title: '并入别处', status: 'absorbed' }),
    ]);
    render(
      <MemoryRouter initialEntries={['/development?view=list']}>
        <DevelopmentPage />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: item.title })).toHaveAttribute('href', '/development/DEV-1');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      '待分诊1',
      '搁置1',
      '待做2',
      '待验收1',
      '可合入1',
      '已上线待核对1',
      '完成1',
      '撤回1',
    ]);
    expect(screen.getByRole('tab', { name: /^待做/ })).toHaveAttribute('aria-selected', 'true');
    for (const gone of ['全部', '未完成', '已暂停']) expect(screen.queryByRole('tab', { name: gone })).toBeNull();
    expect(screen.getByText('实现中的技术债')).toBeInTheDocument();
    expect(screen.queryByText('已处理的故障')).not.toBeInTheDocument();

    const seen: string[] = [];
    for (const name of ['待分诊', '搁置', '待做', '待验收', '可合入', '已上线待核对', '完成', '撤回']) {
      fireEvent.click(screen.getByRole('tab', { name: new RegExp('^' + name) }));
      seen.push(...[...document.querySelectorAll('[data-item-id]')].map((row) => row.getAttribute('data-item-id')!));
    }
    expect(seen.sort()).toEqual(['DEV-1', 'DEV-2', 'DEV-3', 'DEV-4', 'DEV-5', 'DEV-6', 'DEV-7', 'DEV-8', 'DEV-9']);

    fireEvent.click(screen.getByRole('tab', { name: /^待做/ }));
    fireEvent.change(screen.getByLabelText('类型'), { target: { value: 'debt' } });
    expect(screen.getByRole('tab', { name: /^待做/ })).toHaveTextContent('1');
    expect(screen.getByRole('tab', { name: /^待分诊/ })).toHaveTextContent('0');
    expect(screen.queryByText(item.title)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /^完成/ }));
    expect(screen.getByText('没有符合筛选条件的事项。')).toBeInTheDocument();
  });

  it('searches every stage and counts the matches under their own tabs', async () => {
    respond([
      listed(item),
      listed({ ...item, id: 'DEV-2', title: '上传失败后重试', status: 'proposed' }),
      listed({ ...item, id: 'DEV-3', title: '上传变慢', status: 'done' }),
    ]);
    render(
      <MemoryRouter initialEntries={['/development?view=list&q=%E4%B8%8A%E4%BC%A0']}>
        <DevelopmentPage />
      </MemoryRouter>,
    );
    await screen.findByRole('tab', { name: /^待分诊1/ });
    expect(screen.getByRole('tab', { name: /^待做/ })).toHaveTextContent('0');
    expect(screen.getByRole('tab', { name: /^完成/ })).toHaveTextContent('1');
  });

  it('shows flags after the title and filters by any of the chosen flags, counted within the tab', async () => {
    respond([
      listed(item, { flags: ['running'] }),
      listed(
        { ...item, id: 'DEV-2', title: '被打回两次', status: 'ready' },
        { flags: ['sent-back', 'merged-unverified'], sentBack: 2 },
      ),
      listed(
        { ...item, id: 'DEV-3', title: '暂停的事项', status: 'ready', pause: { kind: 'waiting-user' } },
        { flags: ['paused'] },
      ),
      listed({ ...item, id: 'DEV-4', title: '超时的事项', status: 'ready' }, { flags: ['expired'] }),
      listed({ ...item, id: 'DEV-6', title: '部分完成的事项', status: 'ready' }, { flags: ['partial'] }),
      listed(
        { ...item, id: 'DEV-5', title: '待验收被打回', status: 'awaiting-verification' },
        { flags: ['sent-back'], sentBack: 1 },
      ),
    ]);
    render(
      <MemoryRouter initialEntries={['/development?view=list']}>
        <DevelopmentPage />
      </MemoryRouter>,
    );
    const sentBack = (await screen.findByText('被打回两次')).closest('tr') as HTMLElement;
    expect(within(sentBack).getByText('被打回 2 次')).toBeInTheDocument();
    const merged = within(sentBack).getByText('未验收已合入');
    expect(merged.className).toContain('bg-danger-soft');
    expect(merged.className).toContain('text-danger-text');
    expect(within(sentBack).getByText('被打回 2 次').className).toContain('bg-tag');
    expect(screen.getByText('暂停：等你决定')).toBeInTheDocument();
    expect(screen.getByText('上次执行超时')).toBeInTheDocument();
    expect(screen.getByText('执行中')).toBeInTheDocument();
    expect(
      within(screen.getByText('部分完成的事项').closest('tr') as HTMLElement).getByText('部分完成'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '标记' }));
    const menu = await screen.findByRole('menu');
    const option = (name: string) => within(menu).getByRole('menuitemcheckbox', { name: new RegExp('^' + name) });
    expect(option('被打回')).toHaveTextContent('被打回1');
    expect(option('设计待批准')).toHaveTextContent('0');
    fireEvent.click(option('被打回'));
    expect(option('被打回')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(option('上次执行超时'));
    const shown = () => [...document.querySelectorAll('[data-item-id]')].map((row) => row.getAttribute('data-item-id'));
    expect(shown()).toEqual(expect.arrayContaining(['DEV-2', 'DEV-4']));
    expect(shown()).toHaveLength(2);
    expect(screen.getByRole('button', { name: '标记' })).toHaveTextContent('被打回、上次执行超时');
    expect(screen.getByRole('tab', { name: /^待验收/ })).toHaveTextContent('1');
    expect(screen.getByRole('tab', { name: /^待做/ })).toHaveTextContent('2');
  });

  it('lists, filters and searches from list entries that carry none of the long fields', async () => {
    const entry = (id: string, title: string, impact: string, status: 'ready' | 'done') => ({
      id,
      title,
      kind: 'bug',
      status,
      stage: statusStage(status, false),
      module: '消息接收',
      impact,
      priority: 0,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
    respond([
      entry('DEV-1', '接收消息失败', '用户发出消息却未得到处理', 'ready'),
      entry('DEV-2', '图片上传变慢', '上传图片要等很久', 'ready'),
      entry('DEV-3', '已处理的故障', '旧问题', 'done'),
    ]);
    render(
      <MemoryRouter initialEntries={['/development?view=list&q=%E4%B8%8A%E4%BC%A0']}>
        <DevelopmentPage />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: '图片上传变慢' })).toBeInTheDocument();
    expect(screen.queryByText('接收消息失败')).not.toBeInTheDocument();
  });

  it('keeps loading and asks again when the Host answers that the registry is still being read', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 202,
        json: async () => ({ pending: true, code: 'development_read_pending' }),
      } as Response)
      .mockResolvedValue({ ok: true, status: 200, json: async () => [listed(item)] } as Response);
    render(
      <MemoryRouter initialEntries={['/development?view=list']}>
        <DevelopmentPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await screen.findByRole('link', { name: item.title }, { timeout: 5_000 })).toBeInTheDocument();
    expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('renders long lists in segments', async () => {
    respond(Array.from({ length: 51 }, (_, index) => listed({ ...item, id: `DEV-${index}`, title: `事项 ${index}` })));
    render(
      <MemoryRouter initialEntries={['/development?view=list']}>
        <DevelopmentPage />
      </MemoryRouter>,
    );
    await screen.findByText('事项 0');
    expect(screen.getAllByRole('link')).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: '显示其余 1 条待做事项' }));
    expect(screen.getAllByRole('link')).toHaveLength(51);
  });

  it('keeps the expanded list after opening an item and coming back', async () => {
    respond(Array.from({ length: 51 }, (_, index) => listed({ ...item, id: `DEV-${index}`, title: `事项 ${index}` })));
    function Back() {
      const navigate = useNavigate();
      return <button onClick={() => navigate(-1)}>back</button>;
    }
    render(
      <MemoryRouter initialEntries={['/development?view=list']}>
        <Routes>
          <Route path="/development" element={<DevelopmentPage />} />
          <Route path="/development/:id" element={<Back />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('事项 0');
    fireEvent.click(screen.getByRole('button', { name: '显示其余 1 条待做事项' }));
    fireEvent.click(screen.getByRole('link', { name: '事项 50' }));
    fireEvent.click(await screen.findByRole('button', { name: 'back' }));

    await screen.findByText('事项 0');
    expect(screen.getAllByRole('link')).toHaveLength(51);
  });

  it('marks a code result from an earlier commit as awaiting review and names a carried result', async () => {
    const target = 'c'.repeat(40);
    respond({
      item: {
        ...item,
        status: 'awaiting-verification',
        revision: target,
        verificationRevision: target,
        acceptance: [
          {
            id: 'c1',
            text: '旧提交上验过',
            check: 'code',
            state: 'met',
            evidence: { text: 'old', by: 'r', at: item.createdAt, revision: 'a'.repeat(40) },
          },
          {
            id: 'c2',
            text: '沿用过来',
            check: 'code',
            state: 'met',
            evidence: { text: 'docs only', by: 'r', at: item.createdAt, revision: target, carriedFrom: 'b'.repeat(40) },
          },
        ],
      },
      history: [],
      executions: [],
    });
    renderDetail();
    const stale = await screen.findByText('旧提交上验过');
    expect(stale.closest('[data-condition]')).toHaveTextContent('待复核');
    expect(screen.getByText('沿用过来').closest('[data-condition]')).toHaveTextContent('沿用 bbbbbbb 的结果');
  });
  describe('acceptance conditions', () => {
    const conditionItem = {
      ...item,
      status: 'follow-up' as const,
      acceptance: [
        {
          id: 'c1',
          text: '单元测试通过',
          check: 'code' as const,
          state: 'met' as const,
          evidence: { text: 'ok', by: 'r', at: item.createdAt, revision: null },
        },
        { id: 'c2', text: '生产面板显示新分级', check: 'production' as const, state: 'open' as const },
        { id: 'c3', text: '手机上看到卡片', check: 'user' as const, state: 'open' as const },
      ],
    };
    function renderSession() {
      const calls: Array<{ url: string; body: unknown }> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const address = String(url);
        if (address.endsWith('/api/auth/session'))
          return Response.json({ configured: true, authenticated: true, provider: 'passkey', username: 'Owner' });
        if (init?.method === 'POST') {
          calls.push({ url: address, body: JSON.parse(String(init.body)) });
          return Response.json({});
        }
        return Response.json({ item: conditionItem, history: [], executions: [] });
      });
      render(
        <MemoryRouter initialEntries={['/development/DEV-1']}>
          <SessionProvider>
            <Routes>
              <Route path="/development/:id" element={<DevelopmentDetailPage />} />
            </Routes>
          </SessionProvider>
        </MemoryRouter>,
      );
      return calls;
    }

    it('puts a check badge in a fixed column, one row per condition, and actions only on the user condition', async () => {
      respond({ item: conditionItem, history: [], executions: [] });
      renderDetail();
      await screen.findByText('单元测试通过');
      const rows = ['c1', 'c2', 'c3'].map((id) => document.querySelector(`[data-condition="${id}"]`) as HTMLElement);
      expect(rows.map((row) => row.querySelector('[data-condition-check]')?.textContent)).toEqual([
        '代码',
        '生产',
        '用户',
      ]);
      expect(rows[0]).toHaveTextContent('已满足');
      expect(rows[1]).toHaveTextContent('等核对');
      expect(rows[0].querySelector('[data-condition-actions]')).toBeNull();
      const agentActions = rows[1].querySelector('[data-condition-actions]') as HTMLElement;
      expect(agentActions).toHaveTextContent('免除');
      expect(within(rows[1]).queryByText('没问题')).not.toBeInTheDocument();
      expect(rows[1].querySelector('[data-condition-state]')).toHaveTextContent('等核对');
      const actions = rows[2].querySelector('[data-condition-actions]') as HTMLElement;
      expect(within(actions).getByText('没问题')).toBeInTheDocument();
      expect(within(actions).getByText('免除')).toBeInTheDocument();
      expect(rows[2].querySelector('[data-condition-state]')).toBeNull();
    });

    it('confirms with an empty body and waives with the reason', async () => {
      const calls = renderSession();
      const confirm = await screen.findByText('没问题');
      await waitFor(() => expect(confirm.closest('button')).not.toBeDisabled());
      fireEvent.click(confirm);
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0].url).toMatch(/\/development\/DEV-1\/conditions\/c3\/confirm$/);
      expect(calls[0].body).toEqual({});

      const userRow = document.querySelector('[data-condition="c3"]') as HTMLElement;
      await waitFor(() => expect(within(userRow).getByText('免除').closest('button')).not.toBeDisabled());
      fireEvent.click(within(userRow).getByText('免除'));
      fireEvent.change(await screen.findByLabelText('免除原因'), { target: { value: '功能已下线' } });
      fireEvent.click(screen.getByRole('button', { name: '确认免除' }));
      await waitFor(() => expect(calls).toHaveLength(2));
      expect(calls[1].url).toMatch(/\/conditions\/c3\/waive$/);
      expect(calls[1].body).toEqual({ reason: '功能已下线' });

      const agentRow = document.querySelector('[data-condition="c2"]') as HTMLElement;
      await waitFor(() => expect(within(agentRow).getByText('免除').closest('button')).not.toBeDisabled());
      fireEvent.click(within(agentRow).getByText('免除'));
      fireEvent.change(await screen.findByLabelText('免除原因'), { target: { value: '改由别处核对' } });
      fireEvent.click(await screen.findByRole('button', { name: '确认免除' }));
      await waitFor(() => expect(calls).toHaveLength(3));
      expect(calls[2].url).toMatch(/\/conditions\/c2\/waive$/);
      expect(calls[2].body).toEqual({ reason: '改由别处核对' });
    });
  });

  it('renders history from before the condition model, labelling old stages and showing unknown ones as written', async () => {
    respond({
      item: { ...item, status: 'awaiting-confirmation' },
      history: [
        { at: item.createdAt, from: null, to: 'proposed', reason: null },
        { at: '2026-09-11T00:00:00Z', from: 'verifying', to: 'observing', reason: null },
        { at: '2026-09-12T00:00:00Z', from: 'observing', to: 'observation-expired', reason: null },
        { at: '2026-09-13T00:00:00Z', from: 'observation-expired', to: 'blocked', reason: null },
        { at: '2026-09-14T00:00:00Z', from: 'blocked', to: 'mystery-stage', reason: null },
      ] as unknown as WorkItemDetail['history'],
      executions: [],
    });
    renderDetail();
    expect(await screen.findByRole('heading', { name: item.title })).toBeInTheDocument();
    const capsules = [...document.querySelectorAll('[data-history] [data-state-capsule]')].map(
      (node) => node.textContent,
    );
    expect(capsules).toEqual([
      '待分诊',
      '待验收',
      '观察中',
      '观察中',
      '观察期满',
      '观察期满',
      '受阻',
      '受阻',
      'mystery-stage',
    ]);
  });
  it('leaves out the review section when an item has no review', async () => {
    respond({ item, history: [], executions: [] });
    renderDetail();
    expect(await screen.findByRole('heading', { name: item.title })).toBeInTheDocument();
    expect(document.querySelector('[data-review]')).toBeNull();
    expect(screen.queryByText('核实结论')).toBeNull();
  });
  it('shows a recorded review with its verdict, reviewer, revision, summary and evidence', async () => {
    respond({
      item: {
        ...item,
        review: {
          verdict: 'current',
          summary: '保存失败后仍然没有重试',
          evidence: ['src/example/save.ts:12 失败后直接返回'],
          revision: 'c'.repeat(40),
          reviewedAt: '2026-09-12T00:00:00Z',
          reviewer: { agent: 'problem_inspector', session: 'codex-1789500000000-abcd1234' },
        },
      },
      history: [],
      executions: [],
    });
    renderDetail();
    const section = (await screen.findByText('保存失败后仍然没有重试')).closest('[data-review]') as HTMLElement;
    expect(section).not.toBeNull();
    expect(within(section).getByText('核实结论')).toBeInTheDocument();
    expect(within(section).getByText('problem_inspector')).toBeInTheDocument();
    expect(within(section).getByText('src/example/save.ts:12 失败后直接返回')).toBeInTheDocument();
    expect(within(section).getByText('ccccccc')).toBeInTheDocument();
  });
  it('shows facts, status history and executions, and switches the report card by execution row', async () => {
    const report = {
      summary: '修复了保存后的重试',
      changes: ['增加重试'],
      evidence: ['集成测试通过'],
      remaining: [],
      revision: 'abc1234def',
      usage: { inputTokens: null, cachedTokens: null, outputTokens: 0 },
    };
    const execution = {
      id: 'e1',
      itemId: item.id,
      role: 'implementation',
      agent: '实现者',
      session: 's1',
      topic: 't1',
      worktree: '/tmp/test',
      status: 'completed',
      startedAt: '2026-09-10T00:00:00Z',
      deadline: item.createdAt,
      finishedAt: '2026-09-10T00:30:00Z',
      report,
      archive: { status: 'pending', reference: null, error: null },
    };
    respond({
      item: { ...item, authorizedBy: 'owner 授权实现', status: 'withdrawn' },
      history: [
        { at: item.createdAt, from: null, to: 'proposed', reason: null },
        { at: '2026-09-10T03:00:00Z', from: 'ready', to: 'withdrawn', reason: '需求已经由其他功能覆盖' },
      ],
      executions: [
        execution,
        {
          ...execution,
          id: 'e2',
          role: 'verification',
          agent: '验证者',
          startedAt: '2026-09-10T01:00:00Z',
          report: { ...report, summary: '独立验证全部通过', verdict: 'pass' },
        },
      ],
    });
    renderDetail();
    expect(await screen.findByRole('heading', { name: item.title })).toBeInTheDocument();
    expect(screen.getByText('模块用途').parentElement).toHaveTextContent(item.purpose);
    expect(screen.getByText('owner 授权实现')).toBeInTheDocument();
    const changes = [...document.querySelectorAll('[data-history] [data-timeline-entry]')].map(
      (node) => node.textContent,
    );
    expect(changes[0]).toContain('登记为待分诊');
    expect(changes[1]).toContain('待做');
    expect(changes[1]).toContain('撤回');
    expect(changes[1]).toContain('需求已经由其他功能覆盖');
    expect(document.querySelector('[data-history] [data-state-capsule="current"]')).toHaveTextContent('撤回');

    expect(screen.getByRole('heading', { name: '独立验证报告：验证者' })).toBeInTheDocument();
    expect(screen.getByText('输入 未记录，缓存 未记录，输出 0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '修复了保存后的重试' }));
    expect(screen.getByRole('heading', { name: '实现报告：实现者' })).toBeInTheDocument();
    expect(screen.getByText('增加重试')).toBeInTheDocument();
  });
});

function groupRow(id: string, extra: Partial<GroupRow> = {}): GroupRow {
  return {
    id,
    title: `事项 ${id}`,
    kind: 'bug',
    status: 'proposed',
    stage: 'triage',
    module: '',
    impact: '',
    moduleKey: null,
    affectsSystem: false,
    pause: null,
    waits: [],
    verdict: null,
    duplicateOf: null,
    candidate: false,
    createdAt: '2026-10-20T00:00:00Z',
    ageDays: 3,
    ...extra,
  };
}
function entriesFor(view: GroupedView): WorkItemListEntry[] {
  const entry = (row: GroupRow, extra: Partial<WorkItemListEntry>) =>
    listed(
      { id: row.id, title: row.title, kind: row.kind, status: row.status, module: row.module, impact: row.impact },
      { createdAt: row.createdAt, stage: row.stage, ...extra },
    );
  return [
    ...view.mainlines.flatMap((group) => [
      listed(
        { id: group.id, title: group.title, kind: 'mainline', status: 'ready' },
        group.rank ? { rank: group.rank } : {},
      ),
      ...group.rows.map((row) => entry(row, { parent: group.id, mainline: group.id })),
    ]),
    ...view.modules.flatMap((group) =>
      group.rows.map((row) => entry(row, row.moduleKey ? { moduleKey: row.moduleKey } : {})),
    ),
  ];
}
function respondGroups(view: GroupedView, extra: unknown[] = []) {
  const items = [...entriesFor(view), ...extra];
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const body = url.includes('/development/groups')
      ? view
      : url.includes('/handbook')
        ? {
            sections: [],
            chapters: [
              { collection: 'system', slug: 'chronicle', title: 'Chronicle 记录与纠错' },
              { collection: 'system', slug: 'web-panel', title: 'Web 面板' },
            ],
          }
        : items;
    return { ok: true, json: async () => body } as Response;
  });
}
function renderGroups(entry = '/development') {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <DevelopmentPage />
    </MemoryRouter>,
  );
}

describe('development grouped view', () => {
  const view: GroupedView = {
    mainlines: [
      {
        kind: 'mainline',
        id: 'ML-1',
        title: '完成迁移',
        rank: 1,
        progress: 'in-progress',
        next: { id: 'M1', title: '事项 M1', role: 'implementation' },
        rows: [
          groupRow('M1', { affectsSystem: true, ageDays: 35 }),
          groupRow('M2', { kind: 'debt' }),
          groupRow('M3'),
          groupRow('M4'),
        ],
      },
      {
        kind: 'mainline',
        id: 'ML-U',
        title: '未排位的主线',
        rank: null,
        progress: 'pending',
        next: null,
        rows: [groupRow('U1', { candidate: true, verdict: 'stale' })],
      },
    ],
    modules: [
      {
        kind: 'module',
        moduleKey: 'chronicle',
        oldestDays: 44,
        roots: ['C1', 'C2'],
        rows: [groupRow('C1', { moduleKey: 'chronicle', ageDays: 44 }), groupRow('C2', { moduleKey: 'chronicle' })],
      },
      {
        kind: 'module',
        moduleKey: 'web-panel',
        oldestDays: 43,
        roots: ['W1'],
        rows: [groupRow('W1', { moduleKey: 'web-panel' })],
      },
      { kind: 'module', moduleKey: null, oldestDays: 50, roots: ['N1'], rows: [groupRow('N1', { ageDays: 50 })] },
    ],
    total: 9,
  };

  const closedMember = listed({
    ...item,
    id: 'M0',
    title: '事项 M0',
    kind: 'bug',
    status: 'done',
    mainline: 'ML-1',
    parent: 'ML-1',
  });

  it('shows mainlines in order with their open counts, then modules, and the first group on the right', async () => {
    respondGroups(view, [closedMember]);
    renderGroups();
    expect(await screen.findByText('9 条未完成。有主线的按主线排位，其余按模块；每组里老的在前。')).toBeInTheDocument();
    const first = document.querySelector('[data-mainline-group="ML-1"]') as HTMLElement;
    expect(within(first).getByText('主线 1')).toBeInTheDocument();
    expect(within(first).getByText('4')).toBeInTheDocument();
    expect(within(first).getByText('事项 M4')).toBeInTheDocument();
    const unranked = document.querySelector('[data-mainline-group="ML-U"]') as HTMLElement;
    expect(within(unranked).getByText('主线')).toBeInTheDocument();
    expect(within(unranked).queryByText('事项 U1')).not.toBeInTheDocument();

    const pane = document.querySelector('[data-development-pane="ML-1"]') as HTMLElement;
    expect(within(pane).getByText('进行中')).toBeInTheDocument();
    expect(within(pane).getByText('5 条，4 条未完成')).toBeInTheDocument();
    expect(pane.querySelector('[data-mainline-next]')).toHaveTextContent('事项 M1');
    expect(within(pane).getAllByText('35 天')).toHaveLength(2);
    const ids = [...pane.querySelectorAll('[data-sub-item]')].map((node) => node.getAttribute('data-sub-item'));
    expect(ids).toEqual(['M1', 'M2', 'M3', 'M4']);
    for (const id of ids) expect(pane.querySelector(`[data-sub-item="${id}"] [data-tree-corner]`)).not.toBeNull();
    const fold = pane.querySelector('[data-tree-closed="ML-1"]') as HTMLElement;
    expect(fold).toHaveTextContent('已关闭 1 条');
    fireEvent.click(fold);
    expect(pane.querySelector('[data-sub-item="M0"]')).toHaveTextContent('完成');

    expect(screen.getByText('不属于任何主线的 4 条')).toBeInTheDocument();
    const modules = [...document.querySelectorAll('[data-module-group]')].map((node) =>
      node.getAttribute('data-module-group'),
    );
    expect(modules).toEqual(['chronicle', 'web-panel', '']);
    expect(screen.getByText('Chronicle 记录与纠错')).toBeInTheDocument();
    expect(screen.getByText('还没归到模块')).toBeInTheDocument();
  });

  it('shows the sub-items of a mainline that starts collapsed once it is clicked', async () => {
    respondGroups(view);
    renderGroups();
    const unranked = (await screen.findByText('未排位的主线')).closest('[data-mainline-group]') as HTMLElement;
    expect(within(unranked).queryByText('事项 U1')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('未排位的主线'));
    const pane = document.querySelector('[data-development-pane="ML-U"]') as HTMLElement;
    expect(within(pane).getByText('事项 U1')).toBeInTheDocument();
    expect(within(pane).getByText('疑似过时', { exact: false })).toBeTruthy();
    expect(within(unranked).getByText('事项 U1')).toBeInTheDocument();
    fireEvent.click(within(unranked).getByRole('button', { name: '收起' }));
    expect(within(unranked).queryByText('事项 U1')).not.toBeInTheDocument();
    expect(document.querySelector('[data-development-pane="ML-U"]')).not.toBeNull();
  });

  it('shows a module and its items on the right when the module is chosen', async () => {
    respondGroups(view);
    renderGroups();
    fireEvent.click(await screen.findByText('Web 面板'));
    const pane = document.querySelector('[data-development-pane="module:web-panel"]') as HTMLElement;
    expect(within(pane).getByRole('heading', { name: 'Web 面板' })).toBeInTheDocument();
    expect(within(pane).getByText('事项 W1')).toBeInTheDocument();
    expect(within(pane).getByText('最老 43 天', { exact: false })).toBeInTheDocument();
  });

  it('opens a group from the address and goes back to the tree with the back link', async () => {
    respondGroups(view);
    renderGroups('/development?group=ML-U');
    await screen.findAllByText('未排位的主线');
    expect(document.querySelector('[data-development-pane="ML-U"]')).not.toBeNull();
    fireEvent.click(document.querySelector('[data-back-link]')!);
    expect(document.querySelector('[data-development-pane="ML-1"]')).not.toBeNull();
  });

  it('filters rows by search and type and drops groups left empty', async () => {
    respondGroups(view);
    renderGroups();
    await screen.findAllByText('完成迁移');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'C2' } });
    expect(screen.queryByText('完成迁移')).not.toBeInTheDocument();
    expect(screen.getAllByText('事项 C2').length).toBeGreaterThan(0);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'debt' } });
    expect(screen.getAllByText('事项 M2').length).toBeGreaterThan(0);
    expect(screen.queryByText('事项 M3')).not.toBeInTheDocument();
  });

  it('keeps the header count in step with the search and the type filter', async () => {
    respondGroups(view);
    renderGroups();
    await screen.findByText('9 条未完成。有主线的按主线排位，其余按模块；每组里老的在前。');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'C2' } });
    expect(screen.getByText('1 条未完成。有主线的按主线排位，其余按模块；每组里老的在前。')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'debt' } });
    expect(screen.getByText('1 条未完成。有主线的按主线排位，其余按模块；每组里老的在前。')).toBeInTheDocument();
  });

  it('writes only the title and the stage in the tree, and the marks once beside the title in the table', async () => {
    const marked: GroupedView = {
      ...view,
      mainlines: [
        {
          ...view.mainlines[0],
          rows: [
            groupRow('M1', { status: 'ready', stage: 'todo', affectsSystem: true, ageDays: 35, waits: ['production'] }),
            groupRow('M2', { pause: 'waiting-user' }),
          ],
        },
      ],
    };
    respondGroups(marked);
    renderGroups();
    const tree = (await screen.findAllByText('完成迁移'))[0].closest('[data-mainline-group]') as HTMLElement;
    const treeRow = tree.querySelector('[data-item-id="M1"]') as HTMLElement;
    expect(treeRow).toHaveTextContent('事项 M1');
    expect(treeRow.querySelector('[data-item-stage="todo"]')).toHaveTextContent('待做');
    for (const mark of ['影响整体', '35 天', '等生产核对', '等用户'])
      expect(within(treeRow).queryByText(mark, { exact: false })).not.toBeInTheDocument();
    expect(tree.querySelector('[data-item-id="M2"]')).not.toHaveTextContent('等');

    const pane = document.querySelector('[data-development-pane="ML-1"]') as HTMLElement;
    const row = pane.querySelector('[data-sub-item="M1"]') as HTMLElement;
    expect(within(row).getByText('影响整体')).toBeInTheDocument();
    expect(row.querySelector('[data-wait="production"]')).not.toBeNull();
    expect(row.querySelector('[data-age]')).toHaveTextContent('35 天');
    expect(within(row).getByText('影响整体').className).toContain('bg-tag');
    expect(pane.querySelector('[data-sub-item="M2"]')).toHaveTextContent('等用户');
  });

  it('switches to the list view and keeps it in the address', async () => {
    const fetch = respondGroups(view);
    renderGroups();
    await screen.findAllByText('完成迁移');
    fireEvent.click(screen.getByRole('button', { name: '列表' }));
    expect(await screen.findByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '列表' })).toHaveAttribute('aria-pressed', 'true');
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/api/runtime-board/development'))).toBe(true);
  });

  it.each(['module-only-key', 'impact-only-key'])('searches %s in the grouped view', async (query) => {
    respondGroups({
      mainlines: [],
      modules: [
        {
          kind: 'module',
          moduleKey: null,
          oldestDays: 3,
          roots: ['MATCH', 'OTHER'],
          rows: [groupRow('MATCH', { module: 'module-only-key', impact: 'impact-only-key' }), groupRow('OTHER')],
        },
      ],
      total: 2,
    });
    renderGroups();
    await screen.findAllByText('事项 MATCH');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: query } });
    expect(screen.getAllByText('事项 MATCH').length).toBeGreaterThan(0);
    expect(screen.queryByText('事项 OTHER')).not.toBeInTheDocument();
  });

  it('shows the list when filtering for mainline records', async () => {
    respondGroups(view);
    renderGroups();
    await screen.findAllByText('完成迁移');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'mainline' } });
    expect(screen.getByRole('button', { name: '列表' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('tablist')).toBeInTheDocument();
  });
});
