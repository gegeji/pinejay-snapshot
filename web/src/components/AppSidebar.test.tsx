import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { shellResources } from '../../../src/shared/i18n/shell-copy';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppSidebar, MobileNav, type AppHostStatus } from './AppSidebar';
import { message } from '../../../src/shared/i18n/messages';
import { panelModulesResponse, type PanelContribution } from '../../../src/shared/contracts/shared/panel';
import { webI18n } from '../i18n';

const WIKI_NAV: PanelContribution = {
  id: 'wiki.nav',
  extensionId: 'wiki',
  slot: 'nav.entry',
  component: 'wiki.nav-entry',
  titleKey: 'wiki.title',
  order: 100,
  route: { path: '/m/wiki' },
};
const WIKI_PAGE: PanelContribution = {
  id: 'wiki.page',
  extensionId: 'wiki',
  slot: 'page',
  component: 'wiki.page',
  titleKey: 'wiki.title',
  order: 100,
  route: { path: '/m/wiki', boardRoute: 'wiki' },
};

const CHRONICLE_LINKS = [
  ['timeline', 'shell.nav.timeline'],
  ['chat', 'shell.nav.chronicleChat'],
  ['entities', 'shell.nav.entities'],
  ['search', 'chronicleStatements.search'],
  ['statements', 'chronicleStatements.title'],
  ['fragments', 'shell.nav.fragments'],
  ['drafts', 'chronicleDrafts.titleNoBook'],
  ['clarifications', 'shell.nav.clarifications'],
  ['system-checks', 'shell.nav.checks'],
] as const;
const CHRONICLE_NAV: PanelContribution = {
  id: 'chronicle.nav',
  extensionId: 'chronicle',
  slot: 'nav.entry',
  component: 'chronicle.nav-entry',
  titleKey: 'shell.nav.chronicle',
  order: 40,
  route: { path: '/m/chronicle/timeline' },
  placement: { after: 'sessions' },
  links: CHRONICLE_LINKS.map(([name, titleKey]) => ({ path: `/m/chronicle/${name}`, titleKey })),
};
const CHRONICLE_PAGE: PanelContribution = {
  id: 'chronicle.page',
  extensionId: 'chronicle',
  slot: 'page',
  component: 'chronicle.page',
  titleKey: 'shell.nav.chronicle',
  order: 40,
  route: { path: '/m/chronicle', boardRoute: 'chronicle reads', subtree: true },
};
const CHRONICLE = [CHRONICLE_NAV, CHRONICLE_PAGE];

function stubShellReads({
  contributions = [],
  approvals = 0,
  confirmations = 0,
  failing = '',
  modulesStatus = 200,
}: {
  contributions?: PanelContribution[];
  approvals?: number;
  confirmations?: number;
  failing?: string;
  modulesStatus?: number;
} = {}) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/modules')) {
      return modulesStatus === 200
        ? Response.json(panelModulesResponse(contributions))
        : new Response('', { status: modulesStatus });
    }
    if (failing && url.includes(failing)) return new Response('', { status: 500 });
    if (url.includes('/confirmations'))
      return Response.json(Array.from({ length: confirmations }, (_, i) => ({ itemId: `c${i}` })));
    if (url.includes('/approvals'))
      return Response.json(Array.from({ length: approvals }, (_, i) => ({ id: `w${i}` })));
    return Response.json([]);
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await act(() => webI18n.changeLanguage('zh-CN'));
});
beforeEach(() => stubShellReads());

describe('AppSidebar', () => {
  it('fails closed when host status is unavailable and exposes the visible theme control', () => {
    const { container } = render(
      <MemoryRouter>
        <AppSidebar hostStatus={{ state: 'unknown', label: message('shell.host.unknown', {}) }} />
      </MemoryRouter>,
    );

    expect(container.querySelector('[data-host-status]')).toHaveAttribute('data-host-status', 'unknown');
    expect(container.querySelector('[data-host-status]')).toHaveAttribute('aria-label', '主机 状态未知');
    expect(container.querySelector('[data-theme-menu]')).toBeInTheDocument();
    expect(container.querySelector('[data-language-menu]')).toBeInTheDocument();
  });

  it('renders the runtime icon rail with a dedicated approval entry', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter initialEntries={['/problems']}>
        <AppSidebar hostStatus={{ state: 'healthy', label: message('shell.host.healthy', { n: 0 }) }} />
      </MemoryRouter>,
    );

    await screen.findByRole('link', { name: '编年史' });
    const nav = screen.getByRole('navigation', { name: '主视图' });
    expect(Array.from(nav.querySelectorAll('a')).map((node) => node.getAttribute('aria-label'))).toEqual([
      '总览',
      '运维',
      '智能体',
      '编年史',
      '服务器登录',
      '开发',
      '可视化',
      '知识与学习',
    ]);
    expect(screen.getByRole('link', { name: '运维' })).toHaveAttribute('href', '/problems');
    expect(screen.getByRole('link', { name: '运维' })).toHaveClass('bg-nav-current', 'text-accent-text');
    expect(document.querySelector('[data-host-status]')).toHaveAttribute('data-host-status', 'healthy');
    expect(screen.queryByRole('link', { name: 'NanoClaw 总览' })).not.toBeInTheDocument();
  });

  it('gives the development slot a pending page and an items page, with exactly one current entry', async () => {
    stubShellReads({ approvals: 2, confirmations: 3 });
    const { unmount } = render(
      <MemoryRouter initialEntries={['/development/approvals']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    const slot = screen.getByRole('link', { name: '开发' });
    expect(slot).toHaveAttribute('href', '/development');
    expect(slot).toHaveClass('bg-nav-current');
    await waitFor(() => expect(within(slot).getByLabelText('5 项')).toBeInTheDocument());
    fireEvent.click(slot);
    const panel = screen.getByRole('navigation', { name: '开发' });
    expect(Array.from(panel.querySelectorAll('a')).map((node) => node.textContent)).toEqual(['待处理5', '事项']);
    expect(panel.querySelectorAll('[aria-current]')).toHaveLength(1);
    expect(within(panel).getByRole('link', { name: '事项' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(panel).getByRole('link', { name: /待处理/ }));
    expect(screen.getByRole('link', { name: '开发' })).toHaveClass('bg-nav-current');
    unmount();

    render(
      <MemoryRouter initialEntries={['/development/DEV-1']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: '开发' })).toHaveClass('bg-nav-current');
  });

  it('shows no count and no dot when either read fails', async () => {
    for (const failing of ['/confirmations', '/approvals']) {
      vi.restoreAllMocks();
      stubShellReads({ approvals: 2, confirmations: 3, failing });
      const { unmount } = render(
        <MemoryRouter initialEntries={['/development']}>
          <AppSidebar />
          <MobileNav />
        </MemoryRouter>,
      );
      await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.length).toBeGreaterThan(2));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByLabelText(/^\d+ 项$/)).toBeNull();
      expect(document.querySelector('[data-more-dot]')).toBeNull();
      unmount();
    }
  });

  it('opens the owning slot secondary pages instead of a shared other-pages bucket', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter initialEntries={['/word']}>
        <AppSidebar />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: '知识与学习' })).toHaveAttribute('href', '/word');
    expect(screen.getByRole('link', { name: '知识与学习' })).toHaveClass('bg-nav-current');
    fireEvent.click(screen.getByRole('link', { name: '知识与学习' }));
    const other = screen.getByRole('navigation', { name: '知识与学习' });
    expect(Array.from(other.querySelectorAll('a')).map((node) => node.textContent)).toEqual([
      '词组',
      '观点',
      '系统手册',
      '记忆',
      '回顾',
      '能力配置',
      '课程',
    ]);

    fireEvent.click(await screen.findByRole('link', { name: '编年史' }));
    const panel = screen.getByRole('navigation', { name: '编年史' });
    expect(panel.parentElement?.querySelector('p')).toBeNull();
    expect(Array.from(panel.querySelectorAll('a')).map((node) => node.textContent)).toEqual([
      '时间线',
      '问史库',
      '实体',
      '搜索',
      '陈述',
      '片段',
      '待提交',
      '史库核对请求',
      '系统核查',
    ]);
    expect(within(panel).getByRole('link', { name: '史库核对请求' })).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications',
    );
    expect(within(panel).getByRole('link', { name: '系统核查' })).toHaveAttribute('href', '/m/chronicle/system-checks');
    expect(within(panel).queryByRole('link', { name: '片段审核' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('link', { name: '事件关系核查' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('link', { name: '组配置' })).not.toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: '问史库' })).toHaveAttribute('href', '/m/chronicle/chat');
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByRole('navigation', { name: 'Chronicle' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ask Chronicle' })).toHaveAttribute('href', '/m/chronicle/chat');
    expect(screen.getByRole('link', { name: 'Chronicle clarification requests' })).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications',
    );
    expect(screen.getByRole('link', { name: 'System checks' })).toHaveAttribute('href', '/m/chronicle/system-checks');
    await act(() => webI18n.changeLanguage('zh-CN'));
  });

  it('closes the slot group panel after navigation', () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('link', { name: '知识与学习' }));
    expect(screen.getByRole('navigation', { name: '知识与学习' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: '课程' }));
    expect(screen.queryByRole('navigation', { name: '知识与学习' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '知识与学习' })).toHaveClass('bg-nav-current');
  });

  it('lists every page by desktop slot order on the mobile more page', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter initialEntries={['/problems']}>
        <MobileNav />
      </MemoryRouter>,
    );

    await screen.findByRole('link', { name: '编年史' });
    expect(screen.getAllByRole('link').map((node) => node.getAttribute('aria-label'))).toEqual([
      '总览',
      '运维',
      '智能体',
      '编年史',
      '服务器登录',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    const sheet = document.querySelector('[data-mobile-menu]')!;
    const panel = screen.getByRole('navigation', { name: '移动端更多页面' });
    expect(screen.getByRole('button', { name: '打开更多页面' })).toHaveClass('text-accent-text');
    expect(screen.getByRole('link', { name: '运维' })).toHaveClass('text-text-muted');
    expect(Array.from(sheet.querySelectorAll('h3')).map((node) => node.textContent)).toEqual([
      '状态与偏好',
      '运维',
      '编年史',
      '开发',
      '知识与学习',
    ]);
    const group = (id: string) =>
      Array.from(panel.querySelector(`[data-more-section="${id}"]`)!.querySelectorAll('a')).map(
        (node) => node.textContent,
      );
    expect(group('ops')).toEqual(['问题', '用量', '接入请求', '访问设备']);
    expect(group('development')).toEqual(['待处理', '事项']);
    expect(group('widgets')).toEqual(['可视化']);
    expect(group('other')).toEqual(['词组', '观点', '系统手册', '记忆', '回顾', '能力配置', '课程']);
    expect(within(panel).getByRole('link', { name: '待提交' })).toHaveAttribute('href', '/m/chronicle/drafts');
    expect(within(panel).getByRole('link', { name: '史库核对请求' })).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications',
    );
    expect(within(panel).getByRole('link', { name: '系统核查' })).toHaveAttribute('href', '/m/chronicle/system-checks');
    expect(sheet.textContent).not.toContain('其余槽位');
    expect(within(panel).getByRole('link', { name: '问题' })).toHaveClass('bg-nav-current', 'text-accent-text');
  });

  it('pops up a bottom-bar slot group and closes it on every way out', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter initialEntries={['/']}>
        <MobileNav />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: '编年史' });
    const ops = screen.getByRole('link', { name: '运维' });
    const opsMenu = () => screen.queryByRole('navigation', { name: '运维' });
    const pages = () => Array.from(opsMenu()!.querySelectorAll('a')).map((node) => node.textContent);

    fireEvent.click(ops);
    expect(ops).toHaveAttribute('aria-current', 'page');
    expect(ops).toHaveAttribute('aria-expanded', 'true');
    expect(pages()).toEqual(['问题', '用量', '接入请求', '访问设备']);
    fireEvent.click(ops);
    expect(opsMenu()).not.toBeInTheDocument();
    expect(ops).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(ops);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(opsMenu()).not.toBeInTheDocument();
    fireEvent.click(ops);
    fireEvent.click(screen.getByRole('button', { name: '关闭相关页面菜单' }));
    expect(opsMenu()).not.toBeInTheDocument();
    fireEvent.click(ops);
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    expect(opsMenu()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    fireEvent.click(ops);
    fireEvent.click(within(opsMenu()!).getByRole('link', { name: '用量' }));
    expect(opsMenu()).not.toBeInTheDocument();
    expect(ops).toHaveClass('text-accent-text');
    fireEvent.click(ops);
    fireEvent.click(screen.getByRole('link', { name: '智能体' }));
    expect(opsMenu()).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '智能体' })).not.toHaveAttribute('aria-expanded');
    fireEvent.click(screen.getByRole('link', { name: '编年史' }));
    const chronicle = screen.getByRole('navigation', { name: '编年史' });
    expect(chronicle).toHaveClass('overflow-y-auto');
    expect(within(chronicle).getByRole('link', { name: '待提交' })).toHaveAttribute('href', '/m/chronicle/drafts');
  });

  it('lets a short window scroll the rail slots while the controls stay below', () => {
    const { container } = render(
      <MemoryRouter>
        <AppSidebar />
      </MemoryRouter>,
    );
    expect(container.querySelector('aside')).toHaveClass('h-dvh');
    const rail = screen.getByRole('navigation', { name: '主视图' });
    expect(rail).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    for (const slot of within(rail).getAllByRole('link')) expect(slot).toHaveClass('size-[40px]', 'shrink-0');
    expect(container.querySelector('[data-host-status]')!.parentElement).toHaveClass('shrink-0');
  });

  it('uses six shrinkable equal columns at the 320px mobile boundary', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter>
        <MobileNav />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: '编年史' });
    const nav = screen.getByRole('navigation', { name: '移动端主视图' });
    expect(nav).toHaveClass('grid-cols-6');
    expect(nav.querySelectorAll('.min-w-0')).toHaveLength(6);
    expect(Array.from(nav.querySelectorAll('a')).map((node) => node.getAttribute('aria-label'))).toEqual([
      '总览',
      '运维',
      '智能体',
      '编年史',
      '服务器登录',
    ]);
    expect(nav.querySelector('[data-theme-menu]')).toBeNull();
  });

  it('shows status, language and a segmented theme control at the top of the more page', () => {
    render(
      <MemoryRouter>
        <MobileNav hostStatus={{ state: 'healthy', label: message('shell.host.healthy', { n: 6 }) }} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    const sheet = document.querySelector('[data-mobile-menu]')!;
    expect(sheet.querySelector('[data-host-status]')).toHaveAttribute('data-host-status', 'healthy');
    const language = screen.getByText('语言').parentElement!;
    const theme = screen.getByText('主题').parentElement!;
    expect(language.nextElementSibling).toBe(theme);
    expect(within(language).getByRole('combobox')).toHaveValue('zh-CN');
    const options = within(theme).getAllByRole('radio');
    expect(options.map((node) => node.textContent)).toEqual(['浅色', '深色', '跟随系统']);
    expect(within(theme).getByRole('radio', { name: '跟随系统' })).toHaveAttribute('aria-checked', 'true');
  });

  it('marks "more" with a dot while approvals wait', async () => {
    stubShellReads({ approvals: 2 });
    const { container } = render(
      <MemoryRouter>
        <MobileNav />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector('[data-more-dot]')).not.toBeNull());
  });

  it('leaves "more" unmarked when nothing waits', async () => {
    const { container } = render(
      <MemoryRouter>
        <MobileNav />
      </MemoryRouter>,
    );
    await act(async () => undefined);
    expect(container.querySelector('[data-more-dot]')).toBeNull();
  });

  it('gives 服务器登录 its own rail slot after 编年史', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter initialEntries={['/server-login']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: '编年史' });
    const rail = screen.getByRole('navigation', { name: '主视图' });
    const names = within(rail)
      .getAllByRole('link')
      .map((node) => node.getAttribute('aria-label') ?? node.textContent);
    expect(names.indexOf('服务器登录')).toBe(names.indexOf('编年史') + 1);
    expect(within(rail).getByRole('link', { name: /服务器登录/ })).toHaveAttribute('href', '/server-login');
    expect(within(rail).getByRole('link', { name: /服务器登录/ })).toHaveClass('bg-nav-current');
    expect(within(rail).getByRole('link', { name: /运维/ })).not.toHaveClass('bg-nav-current');
  });
});

it.each(['unknown', 'healthy', 'degraded'] as const)(
  'keeps the open menu, selected route and %s host fact while all four Shell languages change',
  async (state) => {
    const engine = i18next.createInstance();
    await engine.init({
      resources: shellResources,
      lng: 'zh-CN',
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const { container } = render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter initialEntries={['/word']}>
          <AppSidebar
            hostStatus={
              {
                state,
                label:
                  state === 'unknown'
                    ? message('shell.host.unknown', {})
                    : state === 'healthy'
                      ? message('shell.host.healthy', { n: 12000 })
                      : message('shell.host.attention', { n: 12000 }),
              } satisfies AppHostStatus
            }
          />
        </MemoryRouter>
      </I18nextProvider>,
    );
    fireEvent.click(screen.getByRole('link', { name: '知识与学习' }));
    const panel = container.querySelector('[data-slot-group-panel]');
    const expected = {
      'zh-CN': ['知识与学习', '词组', '关闭相关页面菜单', '主机 需注意，涉及 12,000 个智能体'],
      en: ['Knowledge and learning', 'Phrases', 'Close related pages menu', 'Host Needs attention, 12,000 agents'],
      'zh-HK': ['知識與學習', '詞組', '關閉相關頁面選單', '主機 需要注意，涉及 12,000 個智能體'],
      ja: ['ナレッジと学習', 'フレーズ', '関連ページのメニューを閉じる', 'ホスト 確認が必要：エージェント12,000件'],
    };
    const otherStates = {
      'zh-CN': ['主机 状态未知', '主机 正常，12,000 个智能体运行中', '（当前）知识与学习', '主题：跟随系统'],
      en: [
        'Host Status unknown',
        'Host Healthy, 12,000 agents running',
        'Knowledge and learning (current)',
        'Theme: System',
      ],
      'zh-HK': ['主機 狀態不明', '主機 正常，12,000 個智能體運行中', '知識與學習（已選取）', '主題：跟隨系統'],
      ja: [
        'ホスト 状態が不明',
        'ホスト 正常、実行中のエージェント12,000件',
        'ナレッジと学習（選択中）',
        'テーマ：システム設定',
      ],
    };
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      const [group, word, close, attention] = expected[locale];
      expect(container.querySelector('[data-slot-group-panel]')).toBe(panel);
      expect(screen.getByRole('navigation', { name: group })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: word })).toHaveAttribute('href', '/word');
      expect(screen.getByRole('button', { name: close })).toBeInTheDocument();
      expect(container.querySelector('[data-host-status]')).toHaveAttribute(
        'aria-label',
        state === 'degraded' ? attention : otherStates[locale][state === 'unknown' ? 0 : 1],
      );
      expect(screen.getByRole('link', { name: group })).toHaveAttribute('title', otherStates[locale][2]);
      expect(container.querySelector('[data-theme-menu]')).toHaveAttribute('aria-label', otherStates[locale][3]);
      expect(container.querySelector('[data-theme-menu]')).toHaveAttribute('data-theme-current', 'system');
      expect(container.querySelector('[data-host-status]')).toHaveAttribute('data-host-status', state);
    }
  },
);

describe('AppSidebar review runs entry', () => {
  it('puts 回顾 after 记忆 in the 知识与学习 slot, which reads as current on a run page', () => {
    render(
      <MemoryRouter initialEntries={['/review-runs/20261025-015931']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: '知识与学习' })).toHaveClass('bg-nav-current');
    fireEvent.click(screen.getByRole('link', { name: '知识与学习' }));
    const other = screen.getByRole('navigation', { name: '知识与学习' });
    const links = Array.from(other.querySelectorAll('a'));
    const review = links.find((node) => node.textContent === '回顾');
    expect(review).toHaveAttribute('href', '/review-runs');
    expect(links.indexOf(review!)).toBe(links.findIndex((node) => node.textContent === '记忆') + 1);
  });
});

describe('AppSidebar module entries', () => {
  const railNames = () =>
    within(screen.getByRole('navigation', { name: '主视图' }))
      .getAllByRole('link')
      .map((node) => node.getAttribute('aria-label'));

  it('shows the wiki entry from the module contribution, before the last slot', async () => {
    stubShellReads({ contributions: [WIKI_NAV, WIKI_PAGE] });
    render(
      <MemoryRouter initialEntries={['/m/wiki']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    const entry = await screen.findByRole('link', { name: '主题百科' });
    expect(entry).toHaveAttribute('href', '/m/wiki');
    expect(entry).toHaveClass('bg-nav-current', 'text-accent-text');
    const names = railNames();
    expect(names.indexOf('主题百科')).toBe(names.indexOf('可视化') + 1);
    expect(names.at(-1)).toBe('知识与学习');
    await waitFor(() => expect(entry.querySelector('svg.lucide-book-open')).not.toBeNull());
  });

  it('leaves no entry and no gap when the module is disabled', async () => {
    stubShellReads({ contributions: [] });
    render(
      <MemoryRouter>
        <AppSidebar />
      </MemoryRouter>,
    );
    await act(async () => undefined);
    expect(railNames()).toHaveLength(7);
    expect(screen.queryByRole('link', { name: '主题百科' })).not.toBeInTheDocument();
  });

  it('keeps the core rail when the module list cannot be read', async () => {
    stubShellReads({ modulesStatus: 500 });
    render(
      <MemoryRouter>
        <AppSidebar />
      </MemoryRouter>,
    );
    await act(async () => undefined);
    expect(railNames()).toHaveLength(7);
    expect(screen.getByRole('link', { name: '运维' })).toBeInTheDocument();
  });

  it('lists the module on the mobile more page and omits it when disabled', async () => {
    stubShellReads({ contributions: [WIKI_NAV, WIKI_PAGE] });
    const { unmount } = render(
      <MemoryRouter>
        <MobileNav />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    const entry = await screen.findByRole('link', { name: '主题百科' });
    expect(entry).toHaveAttribute('href', '/m/wiki');
    unmount();
    vi.restoreAllMocks();
    stubShellReads({ contributions: [] });
    render(
      <MemoryRouter>
        <MobileNav />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    await act(async () => undefined);
    expect(screen.queryByRole('link', { name: '主题百科' })).not.toBeInTheDocument();
  });

  it('places an entry after the core slot it names and opens its own page group', async () => {
    stubShellReads({ contributions: CHRONICLE });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/entity/7']}>
        <AppSidebar />
      </MemoryRouter>,
    );
    const entry = await screen.findByRole('link', { name: '编年史' });
    const names = railNames();
    expect(names.indexOf('编年史')).toBe(names.indexOf('智能体') + 1);
    expect(entry).toHaveAttribute('href', '/m/chronicle/timeline');
    expect(entry).toHaveClass('bg-nav-current');
    await waitFor(() => expect(entry.querySelector('svg.lucide-scroll-text')).not.toBeNull());
    fireEvent.click(entry);
    const panel = screen.getByRole('navigation', { name: '编年史' });
    expect(Array.from(panel.querySelectorAll('a')).map((node) => node.getAttribute('href'))).toEqual(
      CHRONICLE_LINKS.map(([name]) => `/m/chronicle/${name}`),
    );
    for (const [locale, label] of Object.entries({
      'zh-CN': '待提交',
      'zh-HK': '待提交',
      en: 'To submit',
      ja: '未提出',
    })) {
      await act(() => webI18n.changeLanguage(locale));
      expect(within(panel).getByRole('link', { name: label })).toHaveAttribute('href', '/m/chronicle/drafts');
    }
  });

  it('keeps an entry without a placement before the last slot, and one placed after the last slot at the end', async () => {
    const after = (id: string, slot: 'other' | 'widgets'): PanelContribution => ({
      ...WIKI_NAV,
      id,
      titleKey: 'shell.nav.checks',
      route: { path: '/m/wiki' },
      placement: { after: slot },
    });
    stubShellReads({ contributions: [WIKI_NAV, WIKI_PAGE] });
    const first = render(
      <MemoryRouter>
        <AppSidebar />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: '主题百科' });
    expect(railNames().at(-2)).toBe('主题百科');
    first.unmount();
    vi.restoreAllMocks();
    stubShellReads({ contributions: [after('wiki.nav', 'other'), WIKI_PAGE] });
    render(
      <MemoryRouter>
        <AppSidebar />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: '系统核查' });
    expect(railNames().at(-1)).toBe('系统核查');
  });

  it('leaves the entry, its pages and the more page group out when chronicle is disabled', async () => {
    stubShellReads({ contributions: [] });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/timeline']}>
        <MobileNav />
      </MemoryRouter>,
    );
    await act(async () => undefined);
    expect(screen.getAllByRole('link').map((node) => node.getAttribute('aria-label'))).toEqual([
      '总览',
      '运维',
      '智能体',
      '服务器登录',
      '开发',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '打开更多页面' }));
    expect(document.querySelector('[data-more-section="module:chronicle.nav"]')).toBeNull();
    expect(screen.queryByRole('link', { name: '系统核查' })).not.toBeInTheDocument();
  });
});
