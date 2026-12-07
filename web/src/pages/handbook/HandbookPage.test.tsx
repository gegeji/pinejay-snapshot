import { message } from '../../../../src/shared/i18n/messages';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act } from '@testing-library/react';
import { handbookResources } from '../../../../src/shared/i18n/handbook-copy';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import HandbookPage from './HandbookPage';

afterEach(() => vi.restoreAllMocks());

const CHAPTERS = [
  {
    id: 'system:overview',
    collection: 'system',
    slug: 'overview',
    sectionId: 'system-foundations',
    order: 0,
    publishedOn: null,
    title: '总览',
    summary: '心智模型',
    sourcePath: 'docs/design/00-overview.md',
    legacySlug: 'overview',
    route: '/docs/system/overview',
  },
  {
    id: 'system:storage',
    collection: 'system',
    slug: 'storage',
    sectionId: 'system-foundations',
    order: 2,
    publishedOn: null,
    title: '存储',
    summary: null,
    sourcePath: 'docs/design/02-storage.md',
    legacySlug: 'storage',
    route: '/docs/system/storage',
  },
  {
    id: 'learning:oauth-owner-race',
    collection: 'learning',
    slug: 'oauth-owner-race',
    sectionId: 'learning-incidents',
    order: 0,
    publishedOn: '2026-08-20',
    title: 'OAuth 所有权竞态',
    summary: null,
    sourcePath: 'docs/learning/2026-08-20-claude-oauth-refresh-owner-race.md',
    legacySlug: null,
    route: '/docs/learning/oauth-owner-race',
  },
  {
    id: 'operations:known-failing-tests',
    collection: 'operations',
    slug: 'known-failing-tests',
    sectionId: 'operations-registries',
    order: 91,
    publishedOn: null,
    title: 'Known Failing Tests',
    summary: null,
    sourcePath: 'coordination/known-failing-tests.md',
    legacySlug: 'known-failing-tests',
    route: '/docs/operations/known-failing-tests',
  },
] as const;

const SECTIONS = [
  {
    id: 'system-foundations',
    title: '系统基础',
    order: 0,
    collection: 'system',
    chapters: CHAPTERS.filter((chapter) => chapter.sectionId === 'system-foundations'),
  },
  {
    id: 'learning-incidents',
    title: '事故与排障',
    order: 10,
    collection: 'learning',
    chapters: CHAPTERS.filter((chapter) => chapter.sectionId === 'learning-incidents'),
  },
  {
    id: 'operations-registries',
    title: '运行登记',
    order: 20,
    collection: 'operations',
    chapters: CHAPTERS.filter((chapter) => chapter.sectionId === 'operations-registries'),
  },
] as const;

function stub(markdown: string): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/runtime-board/handbook') {
      return { ok: true, status: 200, json: async () => ({ sections: SECTIONS, chapters: CHAPTERS }) } as Response;
    }
    const match = /\/api\/runtime-board\/handbook\/documents\/([a-z-]+)\/([a-z0-9-]+)$/.exec(url);
    if (match) {
      const chapter = CHAPTERS.find((entry) => entry.collection === match[1] && entry.slug === match[2]);
      if (chapter) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ...chapter, markdown, updatedAtMs: 1755180000000 }),
        } as Response;
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as Response;
  }) as unknown as typeof fetch;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>;
}

function renderAt(path: string, markdown = '# 总览\n\n正文段落。\n') {
  stub(markdown);
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/docs" element={<HandbookPage />} />
        <Route path="/docs/:collection/:slug" element={<HandbookPage />} />
        <Route path="/docs/:legacySlug" element={<HandbookPage legacy />} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

describe('HandbookPage', () => {
  it('opens a newly chosen chapter at its top inside the scrolling container', async () => {
    stub('# 总览\n\n正文段落。\n');
    const writes: number[] = [];
    render(
      <div
        data-testid="scroller"
        style={{ overflowY: 'auto' }}
        ref={(el) => {
          if (!el || Object.getOwnPropertyDescriptor(el, 'scrollTop')) return;
          let value = 800;
          Object.defineProperty(el, 'scrollTop', {
            configurable: true,
            get: () => value,
            set: (next: number) => {
              value = next;
              writes.push(next);
            },
          });
        }}
      >
        <MemoryRouter initialEntries={['/docs/system/overview']}>
          <Routes>
            <Route path="/docs/:collection/:slug" element={<HandbookPage />} />
          </Routes>
        </MemoryRouter>
      </div>,
    );
    await screen.findByRole('heading', { level: 1, name: '总览' });
    writes.length = 0;
    fireEvent.click(within(document.querySelector('#handbook-toc') as HTMLElement).getByRole('link', { name: '存储' }));
    await waitFor(() => expect(writes).toContain(0));
  });

  it('lands /docs on the first chapter and renders its markdown', async () => {
    renderAt('/docs');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeTruthy());
    expect(screen.getByTestId('location')).toHaveTextContent('/docs/system/overview');
    expect(screen.getByText('正文段落。')).toBeTruthy();
    expect(screen.getByRole('link', { name: '总览' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: '存储' })).not.toHaveAttribute('aria-current');
  });

  it('removes CJK soft-break gaps while preserving English word boundaries and explicit breaks', async () => {
    renderAt(
      '/docs/system/overview',
      '# 总览\n\n你在\nTelegram中配置Runtime\nBoard，再由Runtime\n返回结果。\n\n第一行  \n第二行\n',
    );
    await waitFor(() => expect(screen.getByText(/Telegram/)).toBeTruthy());

    const mixedParagraph = screen.getByText(/Telegram/);
    expect(mixedParagraph.textContent).toBe('你在Telegram中配置Runtime Board，再由Runtime返回结果。');

    const explicitBreakParagraph = screen.getByText(/第一行/);
    expect(explicitBreakParagraph.querySelector('br')).not.toBeNull();
    expect(explicitBreakParagraph.textContent).toBe('第一行\n第二行');
  });

  it('turns relative chapter file links into SPA routes', async () => {
    renderAt('/docs/system/overview', '见[存储章](02-storage.md)与[外部](https://example.com)。\n');
    await waitFor(() => expect(screen.getByRole('link', { name: '存储章' })).toBeTruthy());
    expect(screen.getByRole('link', { name: '存储章' })).toHaveAttribute('href', '/docs/system/storage');
    const external = screen.getByRole('link', { name: '外部' });
    expect(external).toHaveAttribute('href', 'https://example.com');
    expect(external).toHaveAttribute('target', '_blank');
  });

  it('renders undisplayed repository targets as selectable code paths instead of false links', async () => {
    renderAt('/docs/system/overview', '实现见[路由入口](../../src/core/router.ts)。\n');
    await waitFor(() => expect(screen.getByText('src/core/router.ts')).toBeTruthy());
    expect(screen.queryByRole('link', { name: '路由入口' })).toBeNull();
    expect(screen.getByText('src/core/router.ts')).toHaveClass('select-all');
    expect(screen.getByText('src/core/router.ts').closest('[data-repo-path]')).toHaveAttribute(
      'data-repo-path',
      'src/core/router.ts',
    );
  });

  it('keeps every catalog group navigable in the fixed directory rail', async () => {
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('link', { name: '存储' })).toBeTruthy());
    expect(screen.queryByRole('link', { name: /OAuth 所有权竞态/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /事故与排障/ }));
    expect(screen.getByRole('link', { name: /OAuth 所有权竞态/ })).toBeTruthy();
    expect(screen.getByRole('link', { name: /OAuth 所有权竞态/ })).toHaveAttribute(
      'href',
      '/docs/learning/oauth-owner-race',
    );
    expect(screen.getByText('2026-08-20')).toBeTruthy();
  });

  it('opens the mobile directory in the shared accessible drawer', async () => {
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('button', { name: '打开手册目录，当前：总览' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '打开手册目录，当前：总览' }));
    const dialog = screen.getByRole('dialog', { name: '手册目录' });
    expect(within(dialog).getByRole('navigation', { name: '移动端手册目录' })).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: '总览' })).toHaveAttribute('aria-current', 'page');
  });

  it('redirects old one-level document URLs to the catalog route and preserves query plus hash', async () => {
    renderAt('/docs/overview?mode=read#数据怎么流过它');
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/docs/system/overview?mode=read#数据怎么流过它'),
    );
  });

  it('renders fenced code blocks as preformatted text, not paragraphs', async () => {
    renderAt('/docs/system/overview', '```bash\npnpm workflow status\n```\n');
    await waitFor(() => expect(screen.getByText('pnpm workflow status')).toBeTruthy());
    expect(screen.getByText('pnpm workflow status').closest('pre')).not.toBeNull();
  });

  it('renders each ## section as an ordinary article heading', async () => {
    renderAt('/docs/system/overview', '# 总览\n\n开场。\n\n## 为什么长这样\n\n机制。\n\n## 数据怎么流过它\n\n流向。\n');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: '为什么长这样' })).toBeTruthy());
    expect(screen.getByRole('heading', { level: 2, name: '数据怎么流过它' })).toBeTruthy();
    expect(document.querySelectorAll('details[data-section-index]')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /折叠全部|展开全部/ })).toBeNull();
    expect(screen.getByText('开场。')).toBeTruthy();
    expect(screen.getByText('机制。')).toBeTruthy();
    expect(screen.getByText('流向。')).toBeTruthy();
  });

  it('keeps section headings addressable by anchor id', async () => {
    renderAt('/docs/system/overview', '# 总览\n\n## 数据怎么流过它\n\n流向。\n');
    await waitFor(() => expect(document.getElementById('数据怎么流过它')).toBeTruthy());
    expect(document.getElementById('数据怎么流过它')?.tagName).toBe('H2');
  });

  it('distinguishes an empty handbook from a load failure', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ chapters: [] }),
    })) as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/docs']}>
        <Routes>
          <Route path="/docs" element={<HandbookPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText(/手册目录为空/)).toBeTruthy());
  });

  it('keeps the fixed directory visible regardless of the retired collapse preference', async () => {
    window.localStorage.removeItem('nanoclaw-handbook-toc-collapsed');
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('link', { name: '存储' })).toBeTruthy());

    expect(screen.getByRole('link', { name: '存储' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /收起桌面目录|展开桌面目录/ })).toBeNull();
    expect(window.localStorage.getItem('nanoclaw-handbook-toc-collapsed')).toBeNull();
  });

  it('does not let a retired collapse preference hide the fixed directory', async () => {
    window.localStorage.setItem('nanoclaw-handbook-toc-collapsed', '1');
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeTruthy());
    expect(screen.getByRole('link', { name: '存储' })).toBeTruthy();
    window.localStorage.removeItem('nanoclaw-handbook-toc-collapsed');
  });

  it('filters the directory from the handbook search box without replacing the active article', async () => {
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeTruthy());

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索手册与学习笔记' }), {
      target: { value: 'OAuth' },
    });

    expect(screen.getByRole('link', { name: /OAuth 所有权竞态/ })).toHaveAttribute(
      'href',
      '/docs/learning/oauth-owner-race',
    );
    expect(screen.queryByRole('link', { name: '存储' })).toBeNull();
    expect(document.querySelector('[data-handbook-article]')).not.toHaveClass('max-w-[780px]');
    expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeTruthy();
  });

  it('filters the fixed desktop directory without creating a second results card', async () => {
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeTruthy());
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索手册与学习笔记' }), {
      target: { value: 'OAuth' },
    });
    expect(screen.getByRole('link', { name: /OAuth 所有权竞态/ })).toBeTruthy();
    expect(document.querySelector('[data-handbook-search-results]')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索手册与学习笔记' }), { target: { value: '无此条目' } });
    expect(
      within(screen.getByRole('navigation', { name: '系统手册目录' })).getByText('没有匹配「无此条目」的文档'),
    ).toBeTruthy();
  });

  it('shows a mobile-directory no-result state with a clear-search action', async () => {
    renderAt('/docs/system/overview');
    await waitFor(() => expect(screen.getByRole('button', { name: '打开手册目录，当前：总览' })).toBeTruthy());
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索手册与学习笔记' }), {
      target: { value: '完全不存在' },
    });
    fireEvent.click(screen.getByRole('button', { name: '打开手册目录，当前：总览' }));
    const dialog = screen.getByRole('dialog', { name: '手册目录' });
    const results = within(dialog)
      .getByText(/没有匹配/)
      .closest('[data-handbook-search-results]');
    expect(results).toHaveAttribute('data-result-count', '0');
    fireEvent.click(within(dialog).getByRole('button', { name: '清除搜索' }));
    expect(within(dialog).getByRole('link', { name: '总览' })).toBeTruthy();
  });

  it('draws 要点 and 注意 blocks as the shared notices with their label first', async () => {
    renderAt('/docs/system/overview', '# 总览\n\n> [!TIP]\n> 先看日志。\n\n> [!WARNING]\n> 不要重启。\n');
    await screen.findByRole('heading', { level: 1, name: '总览' });
    const tip = document.querySelector('[data-callout="tip"]') as HTMLElement;
    const warning = document.querySelector('[data-callout="warning"]') as HTMLElement;
    expect(tip).toHaveAttribute('data-notice', 'info');
    expect(warning).toHaveAttribute('data-notice', 'warn');
    expect(tip).toHaveTextContent('要点 先看日志。');
    expect(warning).toHaveTextContent('注意 不要重启。');
  });

  it('matches the reading typography: chapter number and lead, numbered sections, table rows, single metadata line', async () => {
    renderAt(
      '/docs/system/overview',
      '# 总览\n\n## 能力档位\n\n### 档位说明\n\n| 档位 | 能力 |\n| --- | --- |\n| observe | 只读 |\n| contribute | 写入 |\n',
    );
    const title = await screen.findByRole('heading', { level: 1, name: '总览' });
    expect(title).toHaveClass('text-[23px]', 'leading-[32px]', 'font-semibold');
    expect(title.parentElement?.textContent).toContain('00');
    expect(screen.getByText('心智模型')).toHaveClass('text-[15px]');
    const section = screen.getByRole('heading', { level: 2, name: '能力档位' });
    expect(section).toHaveClass('text-[19px]');
    expect(section.textContent).toBe('1能力档位');
    const subheading = screen.getByRole('heading', { level: 3, name: '档位说明' });
    expect(subheading).toHaveClass('m-0', 'font-semibold');
    expect(subheading).not.toHaveClass('text-body');
    expect(document.querySelector('[data-handbook-table]')).not.toBeNull();
    expect(screen.getByRole('button', { name: '查看这篇的修改记录' })).not.toHaveClass('underline');
    expect(screen.getAllByText(/最近更新/)).toHaveLength(1);
  });

  describe('layer tabs', () => {
    const LAYERED = [
      '# 总览',
      '',
      '开场。',
      '',
      '<!-- tab: guide 使用指南 -->',
      '',
      '## 日常操作',
      '',
      '操作正文。',
      '',
      '<!-- tab: mechanism 机制原理 -->',
      '',
      '## 整体分工',
      '',
      '分工正文，详见[数据表](#数据表)。',
      '',
      '## 失败退避',
      '',
      '退避正文。',
      '',
      '<!-- tab: reference 规格参考 -->',
      '',
      '## 数据表',
      '',
      '表正文。',
      '',
    ].join('\n');

    it('shows one layer at a time under design-system tabs, numbering each layer from 1', async () => {
      renderAt('/docs/system/overview', LAYERED);
      const tablist = await screen.findByRole('tablist', { name: '本章分层' });
      const tabs = within(tablist).getAllByRole('tab');
      expect(tabs.map((tab) => tab.textContent)).toEqual(['使用指南', '机制原理', '规格参考']);
      expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
      expect(tabs[0]).toHaveClass('h-[36px]', 'shadow-[inset_0_-2px_0_var(--accent)]');
      expect(screen.getByRole('heading', { level: 1, name: '总览' })).toBeTruthy();
      expect(screen.getByText('开场。')).toBeTruthy();
      expect(screen.getByText('操作正文。')).toBeTruthy();
      expect(screen.queryByText('退避正文。')).toBeNull();
      expect(screen.getByRole('heading', { level: 2, name: '日常操作' }).textContent).toBe('1日常操作');

      fireEvent.click(tabs[1]);
      await waitFor(() =>
        expect(screen.getByTestId('location')).toHaveTextContent('/docs/system/overview?tab=mechanism'),
      );
      expect(screen.queryByText('操作正文。')).toBeNull();
      expect(screen.getByRole('heading', { level: 2, name: '整体分工' }).textContent).toBe('1整体分工');
      expect(screen.getByRole('heading', { level: 2, name: '失败退避' }).textContent).toBe('2失败退避');
      expect(within(screen.getByRole('tablist')).getByRole('tab', { name: '机制原理' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      const outline = screen.getByRole('navigation', { name: '本章目录' });
      expect(
        within(outline)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['1 整体分工', '2 失败退避']);

      fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: '使用指南' }));
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/docs\/system\/overview$/));
    });

    it('opens the layer named in the address', async () => {
      renderAt('/docs/system/overview?tab=reference', LAYERED);
      expect(await screen.findByText('表正文。')).toBeTruthy();
      expect(screen.queryByText('操作正文。')).toBeNull();
    });

    it('switches to the layer that holds a linked anchor', async () => {
      renderAt('/docs/system/overview#%E6%95%B0%E6%8D%AE%E8%A1%A8', LAYERED);
      await waitFor(() =>
        expect(screen.getByTestId('location')).toHaveTextContent('/docs/system/overview?tab=reference#'),
      );
      expect(await screen.findByText('表正文。')).toBeTruthy();
      expect(document.getElementById('数据表')?.tagName).toBe('H2');
    });

    it('folds the tabs away while the change history compares the whole file', async () => {
      renderAt('/docs/system/overview', LAYERED);
      await screen.findByRole('tablist');
      fireEvent.click(screen.getByRole('button', { name: '查看这篇的修改记录' }));
      await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull());
      expect(screen.queryByText('操作正文。')).toBeNull();
    });

    it('keeps a chapter without markers in one column', async () => {
      renderAt('/docs/system/overview', '# 总览\n\n## 甲\n\n甲正文。\n\n## 乙\n\n乙正文。\n');
      expect(await screen.findByText('乙正文。')).toBeTruthy();
      expect(screen.getByText('甲正文。')).toBeTruthy();
      expect(screen.queryByRole('tablist')).toBeNull();
    });
  });
});

it('keeps handbook search and source text while changing four languages without refetching', async () => {
  stub('# 总览\n\n正文段落。\n');
  const engine = i18next.createInstance();
  await engine.init({
    lng: 'zh-CN',
    fallbackLng: false,
    resources: handbookResources,
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/docs/system/overview']}>
        <Routes>
          <Route path="/docs/:collection/:slug" element={<HandbookPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await screen.findByText('正文段落。');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: '总览' } });
  const requests = vi.mocked(fetch).mock.calls.length;
  for (const [locale, label] of [
    ['en', 'Search handbook and learning notes'],
    ['zh-HK', '搜尋手冊與學習筆記'],
    ['ja', 'マニュアルと学習ノートを検索'],
    ['zh-CN', '搜索手册与学习笔记'],
  ]) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByRole('searchbox', { name: label })).toHaveValue('总览');
    expect(screen.getByText('正文段落。')).toBeTruthy();
  }
  expect(fetch).toHaveBeenCalledTimes(requests);
});

it('renders one matching handbook document in natural English', async () => {
  stub('# 总览\n\n正文段落。\n');
  const engine = i18next.createInstance();
  await engine.init({
    lng: 'en',
    fallbackLng: false,
    resources: handbookResources,
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/docs/system/overview']}>
        <Routes>
          <Route path="/docs/:collection/:slug" element={<HandbookPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await screen.findByText('正文段落。');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'OAuth' } });
  fireEvent.click(screen.getByRole('button', { name: /Open handbook directory/ }));
  expect(screen.getByText('1 document')).toBeTruthy();
});

it('keeps the mobile directory mounted while translating built-in category titles in four languages', async () => {
  stub('# 总览\n\n正文段落。\n');
  const read = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === '/api/runtime-board/handbook'
      ? ({
          ok: true,
          status: 200,
          json: async () => ({
            sections: SECTIONS.map((section) =>
              section.id === 'system-foundations'
                ? { ...section, titleMessage: message('handbook.section.systemFoundations', {}) }
                : section,
            ),
            chapters: CHAPTERS,
          }),
        } as Response)
      : read(input, init),
  ) as typeof fetch;
  const engine = i18next.createInstance();
  await engine.init({
    lng: 'zh-CN',
    fallbackLng: false,
    resources: handbookResources,
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter initialEntries={['/docs/system/overview']}>
        <Routes>
          <Route path="/docs/:collection/:slug" element={<HandbookPage />} />
        </Routes>
      </MemoryRouter>
    </I18nextProvider>,
  );
  await screen.findByText('正文段落。');
  const bar = screen.getByRole('button', { name: /打开手册目录/ });
  const search = screen.getByRole('searchbox');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '总览' } });
  fireEvent.click(bar);
  const dialog = screen.getByRole('dialog');
  dialog.scrollTop = 41;
  const requests = vi.mocked(fetch).mock.calls.length;
  for (const [locale, title] of [
    ['en', 'System foundations'],
    ['zh-HK', '系統基礎'],
    ['ja', 'システムの基礎'],
    ['zh-CN', '系统基础'],
  ]) {
    await act(() => engine.changeLanguage(locale));
    expect(within(bar).getByText(title)).toBeTruthy();
    expect(within(bar).getByText('总览')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog.scrollTop).toBe(41);
    expect(search).toHaveValue('总览');
    expect(screen.getByText('正文段落。')).toBeTruthy();
  }
  expect(fetch).toHaveBeenCalledTimes(requests);
});
