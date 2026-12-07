import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import WordPage from './WordPage';

const payload = {
  generatedAt: '2026-07-12T00:00:00.000Z',
  phrases: {
    entries: [
      {
        id: 'p1',
        createdAt: '',
        expression: 'non-trivial',
        requestedExpression: '',
        language: 'en',
        topic: '',
        source: { title: '文章', location: '', url: '', date: '' },
        quote: 'source quote',
        meaning: '有实质创新的',
        explanation: '不是直接套用常见答案。',
        simpleRewrite: '',
        tags: [],
      },
    ],
    total: 1,
    topics: [],
    nextOffset: null,
  },
  eudic: {
    available: true,
    source: 'database',
    sourceLabel: '欧路词库',
    snapshotId: 'abc123',
    importedAt: '2026-07-12T00:00:00.000Z',
    total: 1,
    words: [
      {
        word: 'outclass',
        phon: '/ˌaʊtˈklɑːs/',
        exp: 'to be much better than somebody',
        context: '',
        star: 0,
        addTime: '',
        organized: false,
      },
    ],
    mode: 'newest',
    nextOffset: null,
  },
  readErrors: [],
};

afterEach(() => vi.restoreAllMocks());

function stub(body: unknown = payload): void {
  globalThis.fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, status: 200, json: async () => body }) as unknown as typeof fetch;
}

describe('WordPage source tabs', () => {
  it('shows eight random words first, expands the batch, then resets after the next batch while newest stays complete', async () => {
    const words = Array.from({ length: 24 }, (_, i) => ({ ...payload.eudic.words[0], word: `w${i}` }));
    const second = Array.from({ length: 24 }, (_, i) => ({ ...payload.eudic.words[0], word: `n${i}` }));
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ...payload,
          eudic: { ...payload.eudic, words, mode: 'shuffle', batch: { index: 0, count: 2 } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ...payload,
          eudic: { ...payload.eudic, words: second, mode: 'shuffle', batch: { index: 1, count: 2 } },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ...payload, eudic: { ...payload.eudic, words, mode: 'newest' } }),
      }) as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/word?source=eudic']}>
        <WordPage />
      </MemoryRouter>,
    );
    await screen.findByText('w0');
    expect(screen.queryByText('w8')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /显示本批其余\s*16\s*个/ }));
    expect(await screen.findByText('w23')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '换一批（随机 24 个）' }));
    await screen.findByText('n0');
    expect(screen.queryByText('n8')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '看最新导入' }));
    expect(await screen.findByText('w23')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /显示本批其余/ })).toBeNull();
  });
  it('shows only the AI source by default and keeps the explanation collapsed', async () => {
    stub();
    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('non-trivial')).toBeInTheDocument();
    expect(screen.queryByText('outclass')).toBeNull();
    expect(screen.queryByRole('button', { name: '换一批' })).toBeNull();
    expect(screen.queryByText('查看 AI 从文章提炼的词组与欧路生词。')).toBeNull();
    expect(screen.getByRole('tab', { name: /AI 文章词组/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('lists Eudic first and writes each count inside the tab label with a thousands separator', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ...payload,
        phrases: { ...payload.phrases, total: 48 },
        eudic: { ...payload.eudic, total: 8728 },
      }),
    }) as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    await screen.findByText('non-trivial');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['欧路生词 8,728', 'AI 文章词组 48']);
    const eudicCount = within(screen.getAllByRole('tab')[0]).getByText('8,728');
    expect(eudicCount).toHaveClass('tabular-nums');
    expect(eudicCount.parentElement).toHaveClass('items-baseline');
    expect(screen.getByText('本页只读')).toBeInTheDocument();
    expect(screen.queryByText('工具')).toBeNull();
  });

  it('groups AI phrases by source article and quotes the original with 「」', async () => {
    const entry = payload.phrases.entries[0];
    const article = {
      title: 'Why Retention Beats Acquisition',
      location: '第 3 段',
      url: 'https://example.com/retention',
      date: '',
    };
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        ...payload,
        phrases: {
          ...payload.phrases,
          total: 3,
          nextOffset: 3,
          entries: [
            {
              ...entry,
              id: 'a',
              expression: 'move the needle',
              topic: '商业写作',
              source: article,
              simpleRewrite: 'change retention',
              tags: ['产品', '指标'],
            },
            { ...entry, id: 'b', expression: 'table stakes', topic: '商业写作', source: article },
            {
              ...entry,
              id: 'c',
              expression: '腑に落ちる',
              language: 'ja',
              topic: '随笔',
              source: { title: '学ぶということ', location: '', url: '', date: '' },
            },
          ],
        },
      }),
    }) as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    const articleLink = await screen.findByRole('link', { name: 'Why Retention Beats Acquisition' });
    expect(articleLink).toHaveAttribute('href', article.url);
    expect(articleLink).toHaveAttribute('target', '_blank');
    expect(articleLink.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(articleLink.querySelector('svg.lucide-external-link')).not.toBeNull();
    expect(screen.getByText('商业写作，英语')).toBeInTheDocument();
    expect(screen.getByText('2 条')).toBeInTheDocument();
    expect(screen.getByText('学ぶということ').closest('a')).toBeNull();
    expect(screen.getByText('随笔，日语')).toBeInTheDocument();
    expect(screen.getAllByText('「source quote」')).toHaveLength(3);
    expect(screen.getByText('简单说：change retention')).toBeInTheDocument();
    expect(screen.getByText('#产品 #指标')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '加载更多词组（已显示 3 / 3）' })).toBeInTheDocument();
    expect(screen.getByText('按文章分组，最近收录在前')).toBeInTheDocument();
  });

  it('labels a phrase saved late last night as 昨天, not 今天, when viewed early this morning', async () => {
    const originalTZ = process.env.TZ;
    process.env.TZ = 'Asia/Shanghai';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-16T00:00:00.000Z'));
    const lateLastNight = {
      ...payload,
      phrases: {
        ...payload.phrases,
        entries: [{ ...payload.phrases.entries[0], createdAt: '2026-07-15T15:00:00.000Z' }],
      },
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => lateLastNight }) as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('non-trivial')).toBeInTheDocument();
    expect(screen.getByText('昨天')).toBeInTheDocument();
    expect(screen.queryByText(/今天/)).toBeNull();
    vi.useRealTimers();
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });

  it('reads a legacy zone-less createdAt as UTC, not the local wall clock (S-28 regression)', async () => {
    const originalTZ = process.env.TZ;
    process.env.TZ = 'Asia/Shanghai';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-16T00:00:00.000Z'));
    const legacyShape = {
      ...payload,
      phrases: {
        ...payload.phrases,
        entries: [{ ...payload.phrases.entries[0], createdAt: '2026-07-15 23:00:00' }],
      },
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, json: async () => legacyShape }) as unknown as typeof fetch;

    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('non-trivial')).toBeInTheDocument();
    expect(screen.getByText('今天')).toBeInTheDocument();
    expect(screen.queryByText(/昨天/)).toBeNull();
    vi.useRealTimers();
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  });

  it('supports an Eudic deep link and keeps Eudic actions local to that tab', async () => {
    stub();
    render(
      <MemoryRouter initialEntries={['/word?source=eudic']}>
        <WordPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('outclass')).toBeInTheDocument();
    expect(screen.queryByText('non-trivial')).toBeNull();
    expect(screen.getByRole('button', { name: '换一批（随机 24 个）' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '看最新导入' })).toBeInTheDocument();
  });

  it('shows the context sentence and the organized state of each Eudic word', async () => {
    stub({
      ...payload,
      eudic: {
        ...payload.eudic,
        total: 612,
        words: [
          { ...payload.eudic.words[0], word: 'ephemeral', context: 'Fame is ephemeral.', organized: false },
          { ...payload.eudic.words[0], word: 'tide over', context: 'Stocks to tide over households.', organized: true },
        ],
        nextOffset: 2,
      },
    });
    render(
      <MemoryRouter initialEntries={['/word?source=eudic']}>
        <WordPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('\u300CFame is ephemeral.\u300D')).toBeInTheDocument();
    expect(screen.getByText('\u300CStocks to tide over households.\u300D')).toBeInTheDocument();
    const states = screen.getAllByText(/^(已整理|未整理)$/).map((el) => el.textContent);
    expect(states).toEqual(['未整理', '已整理']);
    expect(screen.getByRole('button', { name: '加载更多生词（已显示 2 / 612）' })).toBeInTheDocument();
  });

  it('links each headword and phrase to the Eudic app as an external link without an underline', async () => {
    stub();
    const { unmount } = render(
      <MemoryRouter initialEntries={['/word?source=eudic']}>
        <WordPage />
      </MemoryRouter>,
    );
    const word = await screen.findByRole('link', { name: 'outclass' });
    expect(word).toHaveAttribute('href', 'eudic://dict/outclass');
    expect(word).not.toHaveAttribute('target');
    expect(word.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(word.querySelector('svg.lucide-external-link')).not.toBeNull();
    unmount();

    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    const phrase = await screen.findByRole('link', { name: 'non-trivial' });
    expect(phrase).toHaveAttribute('href', 'eudic://dict/non-trivial?context=source%20quote');
    expect(phrase.className).not.toMatch(/(^|\s)underline(\s|$)/);
    expect(phrase.querySelector('svg.lucide-external-link')).not.toBeNull();
  });

  describe('state and context on both layouts', () => {
    const words = (organized: boolean | null) => [
      { ...payload.eudic.words[0], word: 'ephemeral', context: 'Fame is ephemeral.', organized },
      { ...payload.eudic.words[0], word: 'curtail', context: '', organized },
    ];
    const narrowScreen = (matches: boolean) =>
      vi.spyOn(window, 'matchMedia').mockImplementation(
        (query: string) =>
          ({
            matches,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
      );
    const renderEudic = () =>
      render(
        <MemoryRouter initialEntries={['/word?source=eudic']}>
          <WordPage />
        </MemoryRouter>,
      );

    it('on a narrow screen puts the state at the row top right and the context under the definition when there is one', async () => {
      stub({ ...payload, eudic: { ...payload.eudic, words: words(true) } });
      const mm = narrowScreen(true);
      renderEudic();
      expect(await screen.findByText('\u300CFame is ephemeral.\u300D')).toBeInTheDocument();
      expect(screen.getAllByText('已整理')).toHaveLength(2);
      expect(screen.getAllByText(/\u300C/)).toHaveLength(1);
      expect(document.body.textContent).not.toMatch(/星级|今天|昨天|天前/);
      mm.mockRestore();
    });

    it('shows no state, on either layout, when the word groups could not be read', async () => {
      stub({ ...payload, eudic: { ...payload.eudic, words: words(null) } });
      const mm = narrowScreen(true);
      const { unmount } = renderEudic();
      await screen.findByText('ephemeral');
      expect(screen.queryByText(/^(已整理|未整理)$/)).toBeNull();
      unmount();
      mm.mockRestore();
      const wide = narrowScreen(false);
      renderEudic();
      await screen.findByText('ephemeral');
      expect(screen.queryByText(/^(已整理|未整理)$/)).toBeNull();
      expect(screen.queryByRole('columnheader', { name: '状态' })).toBeNull();
      wide.mockRestore();
    });
  });

  it('switches sources through the URL-backed tab control and arrow keys', async () => {
    stub();
    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    const ai = await screen.findByRole('tab', { name: /AI 文章词组/ });
    fireEvent.keyDown(ai, { key: 'ArrowRight' });
    await waitFor(() => expect(screen.getByRole('tab', { name: /欧路生词/ })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByText('outclass')).toBeInTheDocument();
  });

  it('stacks phrases without table columns on a narrow screen', async () => {
    stub();
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: true,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
    render(
      <MemoryRouter initialEntries={['/word']}>
        <WordPage />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'non-trivial' });
    expect(screen.queryByText('词组', { selector: 'span' })).toBeNull();
    expect(screen.queryByText('原文')).toBeNull();
    expect(screen.getByText('有实质创新的')).toBeInTheDocument();
    matchMedia.mockRestore();
  });
});
