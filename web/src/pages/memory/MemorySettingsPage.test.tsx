import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { memoryCopyResources } from '../../../../src/shared/i18n/memory-settings-copy';
import { productErrorResources } from '../../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import MemorySettingsPage from './MemorySettingsPage';
import type { PolicyView } from './types';
import { webI18n } from '../../i18n';

afterEach(async () => {
  await act(() => webI18n.changeLanguage('zh-CN'));
  vi.restoreAllMocks();
});

function policy(overrides: Partial<PolicyView> = {}): PolicyView {
  return {
    settings: [],
    logicalChannels: [],
    messagingGroups: [],
    bindings: [],
    ...overrides,
  } as PolicyView;
}

function populated(): PolicyView {
  return policy({
    settings: [
      {
        scope_type: 'default',
        scope_id: '',
        capability_mode: 'contribute',
        working_memory_mode: 'enabled',
        export_mode: 'inherit',
        write_mode: 'inherit',
        space: null,
        created_at: '2026-07-22T00:00:00Z',
        updated_at: '2026-07-22T00:00:00Z',
      },
      {
        scope_type: 'logical_channel',
        scope_id: 'feed_intel',
        capability_mode: 'observe',
        working_memory_mode: 'inherit',
        export_mode: 'disabled',
        write_mode: 'inherit',
        space: null,
        created_at: '2026-08-19T00:00:00Z',
        updated_at: '2026-08-19T00:00:00Z',
      },
    ],
    logicalChannels: [
      { id: 'feed_intel', name: '情报摘要' },
      { id: 'book_augustine', name: '书院 · 奥古斯丁' },
    ],
    messagingGroups: [{ id: 'mg-beauty', name: '课程 · 美妆', channelType: 'telegram' }],
    bindings: [
      {
        sessionId: 'session-1',
        agentGroupId: 'feed_intel',
        agentName: 'Feed',
        logicalChannelId: 'feed_intel',
        logicalChannelName: '情报摘要',
        messagingGroupId: null,
        messagingGroupName: null,
        provider: 'codex',
        containerStatus: 'running',
        effective: {
          capability: 'observe',
          workingMemoryEnabled: false,
          exportEnabled: false,
          writeEnabled: false,
          space: null,
          chronicleSurface: false,
        },
        sources: {
          capability: 'logical_channel:feed_intel',
          workingMemory: 'system:chronicle',
          export: 'logical_channel:feed_intel',
          space: 'built_in',
        },
        tools: {
          mcpAttached: true,
          mcp: ['memory_search'],
          builtIn: [],
          enforcement: 'provider_advisory',
          runningTurnMayBeStale: true,
        },
      },
    ],
  });
}

function withOwnSpace(): PolicyView {
  return policy({
    settings: [
      {
        scope_type: 'default',
        scope_id: '',
        capability_mode: 'contribute',
        working_memory_mode: 'enabled',
        export_mode: 'inherit',
        write_mode: 'inherit',
        space: null,
        created_at: '2026-07-22T00:00:00Z',
        updated_at: '2026-07-22T00:00:00Z',
      },
      {
        scope_type: 'logical_channel',
        scope_id: 'talk_review',
        capability_mode: 'curate',
        working_memory_mode: 'inherit',
        export_mode: 'disabled',
        write_mode: 'inherit',
        space: 'raft-team-v2',
        created_at: '2026-09-11T00:00:00Z',
        updated_at: '2026-09-11T00:00:00Z',
      },
    ],
    logicalChannels: [{ id: 'talk_review', name: '记忆治理审阅' }],
  });
}

type Handler = (body: Record<string, unknown>) => { status: number; json: unknown };

const ROUTE_CONFIRMATION = {
  action: 'update',
  scope: { type: 'logical_channel', id: 'feed_intel', name: 'Feed intel' },
};
const confirmFirst: Handler = (body) =>
  body.confirm === true
    ? { status: 200, json: {} }
    : { status: 409, json: { requiresConfirm: true, opId: 'op-2', confirmation: ROUTE_CONFIRMATION } };

function stubFetch(view: () => PolicyView, writes: Record<string, Handler> = {}) {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  let reads = 0;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/nmem/policy') {
      reads += 1;
      return { ok: true, status: 200, json: async () => view() } as Response;
    }
    const handler = writes[url];
    if (handler && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      posts.push({ url, body });
      const result = handler(body);
      return { ok: result.status < 400, status: result.status, json: async () => result.json } as Response;
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }) as unknown as typeof fetch;
  return { posts, reads: () => reads };
}

describe('MemorySettingsPage', () => {
  it('stacks each scope into a two-line card on a narrow screen and keeps the row actions', async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    try {
      const fetchStub = stubFetch(populated, {
        '/api/nmem/policy/scopes/unset': () => ({ status: 200, json: {} }),
      });
      render(<MemorySettingsPage />);
      await screen.findByText('每个会话按「话题、频道、默认」的顺序取第一项单独设置；没有单独设置时用默认这一行。');
      expect(document.querySelector('[class*="grid-cols-[minmax(160px"]')).toBeNull();
      expect(
        await screen.findByText('可写入（本行设置），工作记忆开启（本行设置），导出对话未指定'),
      ).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: '修改' }).length).toBeGreaterThan(1);
      await userEvent.click(screen.getByRole('button', { name: '恢复继承' }));
      await waitFor(() => expect(fetchStub.posts).toHaveLength(1));
    } finally {
      window.matchMedia = original;
    }
  });

  it('keeps the saved notice visible after the post-write policy refresh', async () => {
    const fetchStub = stubFetch(populated, {
      '/api/nmem/policy/scopes/unset': () => ({ status: 200, json: {} }),
    });

    render(<MemorySettingsPage />);
    await waitFor(() => expect(fetchStub.reads()).toBe(1));

    await userEvent.click(await screen.findByRole('button', { name: '恢复继承' }));

    await waitFor(() => expect(fetchStub.reads()).toBe(2));
    const saved = '已保存。正在运行的容器要等当前回合结束后才换用新工具集。';
    expect(await screen.findByText(saved)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText(saved)).toBeInTheDocument();
  });

  it('edits a row inline and writes the three policy fields', async () => {
    const fetchStub = stubFetch(populated, {
      '/api/nmem/policy/scopes/update': () => ({ status: 200, json: {} }),
    });
    render(<MemorySettingsPage />);

    const channelRow = (await screen.findByText('1 个会话在用')).closest('.grid') as HTMLElement;
    const edit = within(channelRow).getByRole('button', { name: '修改' });
    expect(edit).toBeEnabled();
    await userEvent.click(edit);
    expect(edit).toHaveAttribute('aria-expanded', 'true');
    expect(edit).toHaveAttribute('aria-current', 'true');

    const editor = screen.getByText('修改「情报摘要」').closest('.grid') as HTMLElement;
    expect(within(editor).getByText('频道')).toBeInTheDocument();
    expect(within(editor).getByText('1 个会话在用')).toBeInTheDocument();
    const capability = within(editor).getByRole('combobox', { name: '记忆能力' });
    expect(capability).toHaveValue('observe');
    expect(within(editor).getByText('开启（继承自默认）')).toBeInTheDocument();
    expect(within(editor).getByText('nMem 默认空间（继承自默认）')).toBeInTheDocument();

    await userEvent.selectOptions(capability, 'contribute');
    expect(within(editor).getByText('本行设置，原为 只读')).toBeInTheDocument();
    await userEvent.click(within(editor).getByRole('button', { name: '保存' }));

    await waitFor(() => expect(fetchStub.posts).toHaveLength(1));
    expect(fetchStub.posts[0]).toMatchObject({
      url: '/api/nmem/policy/scopes/update',
      body: {
        scopeType: 'logical_channel',
        scopeId: 'feed_intel',
        capabilityMode: 'contribute',
        workingMemoryMode: 'inherit',
        exportMode: 'disabled',
      },
    });
    expect(fetchStub.posts[0].body).not.toHaveProperty('space');
    expect(await screen.findByText('已保存。正在运行的容器要等当前回合结束后才换用新工具集。')).toBeInTheDocument();
    expect(screen.queryByText('修改「情报摘要」')).toBeNull();
  });

  it('clears a row’s own space when 继承 is chosen, matching the inherited source line', async () => {
    const fetchStub = stubFetch(withOwnSpace, { '/api/nmem/policy/scopes/update': confirmFirst });
    render(<MemorySettingsPage />);

    const row = (await screen.findByText('记忆治理审阅')).closest('.grid') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: '修改' }));
    const editor = screen.getByText('修改「记忆治理审阅」').closest('.grid') as HTMLElement;
    const space = within(editor).getByRole('combobox', { name: '空间' });
    expect(space).toHaveValue('named');
    expect(within(editor).getByRole('textbox', { name: '空间名' })).toHaveValue('raft-team-v2');
    expect(
      within(space)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['继承', '指定空间']);

    await userEvent.selectOptions(space, 'inherit');
    expect(within(editor).getByText('nMem 默认空间（继承自默认）')).toBeInTheDocument();
    await userEvent.click(within(editor).getByRole('button', { name: '保存' }));

    await waitFor(() => expect(fetchStub.posts).toHaveLength(1));
    expect(fetchStub.posts[0].body).toMatchObject({
      scopeType: 'logical_channel',
      scopeId: 'talk_review',
      space: null,
    });
    expect(await screen.findByText('确认保存「记忆治理审阅」的修改')).toBeInTheDocument();
    expect(screen.getByText(/空间从「raft-team-v2」改为「继承」/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(fetchStub.posts).toHaveLength(2));
    expect(fetchStub.posts[1].body).toMatchObject({ opId: 'op-2', confirm: true, space: null });
  });

  it('keeps an unchanged named space out of the request', async () => {
    const fetchStub = stubFetch(withOwnSpace, { '/api/nmem/policy/scopes/update': () => ({ status: 200, json: {} }) });
    render(<MemorySettingsPage />);

    const row = (await screen.findByText('记忆治理审阅')).closest('.grid') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: '修改' }));
    const editor = screen.getByText('修改「记忆治理审阅」').closest('.grid') as HTMLElement;
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '导出对话' }), 'inherit');
    await userEvent.click(within(editor).getByRole('button', { name: '保存' }));

    await waitFor(() => expect(fetchStub.posts).toHaveLength(1));
    expect(fetchStub.posts[0].body).toMatchObject({ exportMode: 'inherit' });
    expect(fetchStub.posts[0].body).not.toHaveProperty('space');
  });

  it('adds a setting for a scope that has none from the header entry', async () => {
    const fetchStub = stubFetch(populated, {
      '/api/nmem/policy/scopes/update': () => ({ status: 200, json: {} }),
    });
    render(<MemorySettingsPage />);

    await userEvent.click(await screen.findByRole('button', { name: '单独设置频道或话题' }));
    const editor = screen.getByText('新增单独设置').closest('.grid') as HTMLElement;
    const scopeType = within(editor).getByRole('combobox', { name: '作用域类型' });
    const scopeObject = within(editor).getByRole('combobox', { name: '作用域对象' });
    const save = within(editor).getByRole('button', { name: '保存' });

    expect(within(scopeObject).queryByRole('option', { name: '情报摘要' })).toBeNull();
    await userEvent.selectOptions(scopeType, 'messaging_group');
    expect(within(scopeObject).getByRole('option', { name: '课程 · 美妆' })).toBeInTheDocument();
    await userEvent.selectOptions(scopeType, 'logical_channel');
    expect(save).toBeDisabled();

    await userEvent.selectOptions(scopeObject, 'book_augustine');
    expect(save).toBeEnabled();
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '记忆能力' }), 'observe');
    expect(within(editor).getByText('本行设置')).toBeInTheDocument();

    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '空间' }), 'named');
    expect(save).toBeDisabled();
    await userEvent.type(within(editor).getByRole('textbox', { name: '空间名' }), '  book-augustine ');
    await userEvent.click(save);

    await waitFor(() => expect(fetchStub.posts).toHaveLength(1));
    expect(fetchStub.posts[0].body).toEqual({
      opId: expect.any(String),
      scopeType: 'logical_channel',
      scopeId: 'book_augustine',
      capabilityMode: 'observe',
      workingMemoryMode: 'inherit',
      exportMode: 'inherit',
      space: 'book-augustine',
    });
  });

  it('confirms an update in place with dictionary text, never the route summary, then resends with confirm', async () => {
    const fetchStub = stubFetch(populated, { '/api/nmem/policy/scopes/update': confirmFirst });
    render(<MemorySettingsPage />);

    const defaultRow = (await screen.findByText('默认', { selector: 'span' })).closest('.grid') as HTMLElement;
    await userEvent.click(within(defaultRow).getByRole('button', { name: '修改' }));
    const editor = screen.getByText('修改「全部会话」').closest('.grid') as HTMLElement;
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '导出对话' }), 'enabled');
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '空间' }), 'named');
    await userEvent.type(within(editor).getByRole('textbox', { name: '空间名' }), 'team-a');
    await userEvent.click(within(editor).getByRole('button', { name: '保存' }));

    expect(await screen.findByText('确认保存「全部会话」的修改')).toBeInTheDocument();
    expect(
      screen.getByText(
        '导出对话从「继承」改为「开启」；空间从「继承」改为「team-a」。这项修改可能扩大数据暴露或工具权限，正在运行的容器要等当前回合结束后才换用新工具集。',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/logical_channel:|feed_intel/)).toBeNull();
    expect(screen.queryByText(/logical_channel:/)).toBeNull();
    expect(fetchStub.posts[0].body).toMatchObject({
      scopeType: 'default',
      scopeId: '',
      exportMode: 'enabled',
      space: 'team-a',
    });

    await userEvent.click(screen.getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(fetchStub.posts).toHaveLength(2));
    expect(fetchStub.posts[1].body).toMatchObject({
      opId: 'op-2',
      confirm: true,
      capabilityMode: 'contribute',
      space: 'team-a',
    });
    expect(await screen.findByText('已保存。正在运行的容器要等当前回合结束后才换用新工具集。')).toBeInTheDocument();
  });

  it('writes the update confirmation in English when the locale is English', async () => {
    await act(() => webI18n.changeLanguage('en'));
    stubFetch(populated, { '/api/nmem/policy/scopes/update': confirmFirst });
    render(<MemorySettingsPage />);

    const row = (await screen.findByText('1 session in use')).closest('.grid') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Edit' }));
    const editor = screen.getByText('Edit “情报摘要”').closest('.grid') as HTMLElement;
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: 'Memory capability' }), 'curate');
    await userEvent.click(within(editor).getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Confirm changes to “情报摘要”')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Memory capability from “Read only” to “Can curate”. This change can widen data exposure or the tool set; running containers switch to the new tool set after the current turn ends.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/logical_channel:|feed_intel/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm save' })).toBeEnabled();
  });

  it('states every scope value together with where it comes from', async () => {
    stubFetch(populated);
    render(<MemorySettingsPage />);

    const row = (await screen.findByText('1 个会话在用')).closest('.grid') as HTMLElement;
    expect(within(row).getByText('情报摘要')).toBeInTheDocument();
    expect(within(row).getByText('只读')).toBeInTheDocument();
    expect(within(row).getAllByText('本行设置')).toHaveLength(2);
    expect(within(row).getByText('开启')).toBeInTheDocument();
    expect(within(row).getAllByText('继承自默认')).toHaveLength(2);

    const defaultRow = screen.getByText('默认', { selector: 'span' }).closest('.grid') as HTMLElement;
    expect(within(defaultRow).getByText('写入 nMem 默认空间')).toBeInTheDocument();
    expect(within(defaultRow).queryByRole('button', { name: '恢复继承' })).toBeNull();
  });

  it('shows the resolver source and tool enforcement for each active session', async () => {
    stubFetch(populated);
    render(<MemorySettingsPage />);

    const binding = (await screen.findByText('Feed')).closest('.grid') as HTMLElement;
    expect(within(binding).getAllByText('来自频道设置')).toHaveLength(2);
    expect(within(binding).getByText('系统限制，不可覆盖')).toBeInTheDocument();
    expect(within(binding).getByText('nMem 默认空间')).toBeInTheDocument();
    expect(within(binding).getByText('memory_search')).toBeInTheDocument();
    expect(within(binding).getByText('仅提示，未强制限制')).toBeInTheDocument();
    expect(within(binding).getByText('当前容器可能仍使用旧工具集')).toBeInTheDocument();
  });

  it('opens the server-requested confirmation in place and resubmits with confirm', async () => {
    const fetchStub = stubFetch(populated, {
      '/api/nmem/policy/scopes/unset': (body) =>
        body.confirm === true
          ? { status: 200, json: {} }
          : { status: 409, json: { requiresConfirm: true, opId: 'op-1', summary: 'raw server summary' } },
    });
    render(<MemorySettingsPage />);

    await userEvent.click(await screen.findByRole('button', { name: '恢复继承' }));
    expect(await screen.findByText('恢复继承会扩大「情报摘要」的记忆能力')).toBeInTheDocument();
    expect(screen.getByText(/记忆能力从「只读」回落到默认「可写入」，会话可以新增和修改记忆/)).toBeInTheDocument();
    expect(screen.getByText('可撤销：之后再把这一行改回「只读」即可')).toBeInTheDocument();
    expect(screen.queryByText('raw server summary')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '确认恢复继承' }));
    await waitFor(() => expect(fetchStub.posts).toHaveLength(2));
    expect(fetchStub.posts[1].body).toMatchObject({
      opId: 'op-1',
      scopeType: 'logical_channel',
      scopeId: 'feed_intel',
      confirm: true,
    });
    expect(await screen.findByText('已保存。正在运行的容器要等当前回合结束后才换用新工具集。')).toBeInTheDocument();
  });
});

async function memoryEngine() {
  const engine = i18next.createInstance();
  await engine.init({ resources: memoryCopyResources, lng: 'zh-CN', fallbackLng: false });
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const)
    engine.addResourceBundle(locale, 'translation', productErrorResources[locale].translation, true, true);
  return engine;
}

describe('memory settings four-language state', () => {
  it('re-renders every pending change and default scope without refetching, then preserves payload while busy', async () => {
    const engine = await memoryEngine();
    const stub = stubFetch(populated, { '/api/nmem/policy/scopes/update': confirmFirst });
    render(
      <I18nextProvider i18n={engine}>
        <MemorySettingsPage />
      </I18nextProvider>,
    );
    const row = (await screen.findByText('默认', { selector: 'span' })).closest('.grid') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: '修改' }));
    const editor = screen.getByText('修改「全部会话」').closest('.grid') as HTMLElement;
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '导出对话' }), 'enabled');
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: '空间' }), 'named');
    await userEvent.type(within(editor).getByRole('textbox', { name: '空间名' }), 'raw-space');
    await userEvent.click(within(editor).getByRole('button', { name: '保存' }));
    await screen.findByText('确认保存「全部会话」的修改');
    const before = JSON.stringify(stub.posts);
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = memoryCopyResources[locale].translation.memorySettings;
      expect(screen.getByText(copy.confirmUpdate.title.replace('{{scope}}', copy.allSessions))).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: copy.editor.spaceName })).toHaveValue('raw-space');
      const body = screen.getByText(/raw-space.*(?:tool set|工具|ツール)/);
      expect(body).toHaveTextContent(copy.column.export);
      expect(body).toHaveTextContent(copy.option.inherit);
      expect(body).toHaveTextContent(copy.mode.enabled);
      expect(JSON.stringify(stub.posts)).toBe(before);
      expect(stub.reads()).toBe(1);
    }
    const oldFetch = globalThis.fetch;
    let complete!: (r: Response) => void;
    globalThis.fetch = vi.fn((input, init) =>
      String(input).includes('/update')
        ? new Promise<Response>((resolve) => {
            complete = resolve;
          })
        : oldFetch(input, init),
    );
    await userEvent.click(screen.getByRole('button', { name: '确认保存' }));
    for (const locale of ['en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(
        screen.getByRole('button', {
          name: memoryCopyResources[locale].translation.memorySettings.confirmUpdate.confirm,
        }),
      ).toBeDisabled();
    }
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body).toEqual({ ...stub.posts[0].body, opId: 'op-2', confirm: true });
    await act(async () => complete({ ok: true, status: 200, json: async () => ({}) } as Response));
  });
  it('re-renders inheritance facts and a received typed failure in place', async () => {
    const engine = await memoryEngine();
    const failure = productFailure('nmem_policy_export', {});
    const stub = stubFetch(populated, {
      '/api/nmem/policy/scopes/unset': (body) =>
        body.confirm
          ? {
              status: 400,
              json: { error: 'raw internal diagnostic', errorCode: failure.code, errorMessage: failure.message },
            }
          : { status: 409, json: { requiresConfirm: true, opId: 'stable-op' } },
    });
    render(
      <I18nextProvider i18n={engine}>
        <MemorySettingsPage />
      </I18nextProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: '恢复继承' }));
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = memoryCopyResources[locale].translation.memorySettings;
      expect(screen.getByText(copy.confirmUnset.undo.replace('{{from}}', copy.capability.observe))).toBeInTheDocument();
      expect(
        screen.getByText(
          copy.confirmUnset.body
            .replace('{{from}}', copy.capability.observe)
            .replace('{{target}}', copy.band.default)
            .replace('{{to}}', copy.capability.contribute)
            .replace('{{effect}}', copy.effect.contribute),
        ),
      ).toBeInTheDocument();
      expect(stub.posts).toHaveLength(1);
      expect(stub.reads()).toBe(1);
    }
    await userEvent.click(screen.getByRole('button', { name: '确认恢复继承' }));
    for (const locale of ['en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('status')).toHaveTextContent(
        productErrorResources[locale].translation.productError.nmemPolicyExport,
      );
      expect(screen.queryByText('raw internal diagnostic')).toBeNull();
      expect(stub.posts).toHaveLength(2);
    }
  });
});
