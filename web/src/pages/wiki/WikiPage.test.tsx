import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { __resetQueryCacheForTest } from '../../lib/queryCache';
import WikiPage from './WikiPage';

afterEach(() => {
  vi.restoreAllMocks();
  __resetQueryCacheForTest();
});

const summary = (number: number, kind: string, title: string, at: string | null = null) => ({
  id: `cit_${number}`,
  number,
  kind,
  title,
  status: 'valid',
  at,
});

const PAGE = {
  id: 'pg_frog',
  title: '玻璃蛙',
  subtitle: 'glass frog',
  version: 4,
  backfilled: false,
  createdAt: '2026-11-14T08:00:00.000Z',
  updatedAt: '2026-11-14T08:00:00.000Z',
  changeCount: 2,
  sections: [
    {
      id: 'sec_lead',
      heading: null,
      version: 1,
      paragraphs: [
        {
          id: 'blk_1',
          version: 1,
          handEdited: false,
          segments: [
            { text: '玻璃蛙睡觉时把红细胞藏进肝脏。' },
            { citation: summary(1, 'library', 'Invented article，Invented Magazine') },
            { citation: { ...summary(1, 'library', 'Invented article，Invented Magazine'), id: 'cit_1b' } },
            { citation: { ...summary(1, 'library', 'Invented article，Invented Magazine'), id: 'cit_1c' } },
            { text: '这种做法在两栖类里少见。' },
            { citation: summary(2, 'unsourced', '讨论时补充的一般知识') },
          ],
        },
      ],
    },
    {
      id: 'sec_2',
      heading: '机制',
      version: 1,
      paragraphs: [
        {
          id: 'blk_2',
          version: 1,
          handEdited: false,
          segments: [
            { text: '血液回流后身体重新变红。' },
            { citation: summary(3, 'conversation', '读书话题', '2026-11-10T09:01:00.000Z') },
          ],
        },
      ],
    },
  ],
  questions: [
    { id: 'q_1', askedOn: '2026-11-14', question: '为什么不会凝血？', answered: false, answer: null, citations: [] },
    {
      id: 'q_2',
      askedOn: '2026-11-14',
      question: '血藏在哪里？',
      answered: true,
      answer: '肝脏。',
      citations: [summary(1, 'library', 'a'), { ...summary(1, 'library', 'a'), id: 'cit_1b' }],
    },
  ],
  citations: [
    summary(1, 'library', 'Invented article，Invented Magazine'),
    summary(2, 'unsourced', '讨论时补充的一般知识'),
    summary(3, 'conversation', '读书话题', '2026-11-10T09:01:00.000Z'),
  ],
  allCitations: [
    { ...summary(1, 'library', 'Invented article，Invented Magazine'), id: 'cit_1b' },
    { ...summary(1, 'library', 'Invented article，Invented Magazine'), id: 'cit_1c' },
    summary(1, 'library', 'Invented article，Invented Magazine'),
    summary(2, 'unsourced', '讨论时补充的一般知识'),
    summary(3, 'conversation', '读书话题', '2026-11-10T09:01:00.000Z'),
  ],
  related: [{ pageId: 'pg_other', title: '透明组织', reason: '同样靠改变血液分布变透明' }],
  sidebar: {
    talked: 2,
    mentions: [
      {
        at: '2026-11-14T08:00:00.000Z',
        channels: ['读书话题', '问答话题'],
        books: ['《Invented Magazine》11 月刊'],
        summaries: ['补进机制'],
        conversation: { sessionId: 'sess-1', messageId: 'msg-9' },
      },
      {
        at: '2026-11-10T09:00:00.000Z',
        channels: [],
        books: ['《Invented Magazine》'],
        summaries: ['建立这一页'],
        conversation: null,
      },
    ],
    neighborhood: [
      { pageId: 'pg_other', title: '透明组织', talked: 1, level: 1, via: null, reason: '同样靠改变血液分布变透明' },
      { pageId: 'pg_far', title: '血液循环', talked: 1, level: 2, via: 'pg_other', reason: '透明靠血液分布' },
    ],
  },
};

const NETWORK = {
  pages: [
    { id: 'pg_frog', title: '玻璃蛙', updatedAt: '2026-11-14T08:00:00.000Z', talked: 3 },
    { id: 'pg_other', title: '透明组织', updatedAt: '2026-11-13T08:00:00.000Z', talked: 2 },
    { id: 'pg_far', title: '血液循环', updatedAt: '2026-11-12T08:00:00.000Z', talked: 1 },
    { id: 'pg_alone', title: '孤立主题', updatedAt: '2026-11-11T08:00:00.000Z', talked: 1 },
  ],
  links: [
    { a: 'pg_frog', b: 'pg_other', reason: '同样靠改变血液分布变透明' },
    { a: 'pg_other', b: 'pg_far', reason: '透明靠血液分布' },
  ],
};

const LIST = {
  pages: NETWORK.pages.map((page) => ({
    id: page.id,
    title: page.title,
    subtitle: null,
    summary: `${page.title}的导语。`,
    updatedAt: page.updatedAt,
    backfilled: false,
  })),
};

const libraryDetail = (id: string, n: number, text: string) => ({
  kind: 'library',
  citation: { ...summary(1, 'library', 'Invented article，Invented Magazine'), id },
  docId: 'doc1',
  book: 'Invented Magazine',
  docTitle: 'Invented article',
  n,
  total: 9,
  text,
});

const DETAILS: Record<string, unknown> = {
  cit_1b: libraryDetail('cit_1b', 6, 'They wake at dusk.'),
  cit_1c: libraryDetail('cit_1c', 7, 'The liver returns the cells.'),
  cit_1: {
    kind: 'library',
    citation: PAGE.citations[0],
    docId: 'doc1',
    book: 'Invented Magazine',
    docTitle: 'Invented article',
    n: 4,
    total: 9,
    text: 'Sleeping glass frogs move most red cells into the liver.',
  },
  cit_3: {
    kind: 'conversation',
    citation: PAGE.citations[2],
    topic: '读书话题',
    at: '2026-11-10T09:01:00.000Z',
    turns: [
      { role: 'user', text: '它们怎么变透明？', timestamp: '2026-11-10T09:00:00.000Z' },
      { role: 'assistant', text: '把红细胞收进肝脏。', timestamp: '2026-11-10T09:01:00.000Z' },
    ],
    fullConversation: null,
  },
};

const SOURCE = {
  docId: 'doc1',
  book: 'Invented Magazine',
  title: 'Invented article',
  paragraphs: ['P0', 'P1', 'P2', 'P3', 'Sleeping glass frogs move most red cells into the liver.', 'P5'],
  uses: [
    {
      citationId: 'cit_1',
      pageId: 'pg_frog',
      pageTitle: '玻璃蛙',
      section: null,
      sentence: '玻璃蛙睡觉时把红细胞藏进肝脏。',
      n: 4,
    },
  ],
};

const SUGGESTIONS = {
  enabled: true,
  suggestions: [
    {
      id: 'sug_1',
      kind: 'comment',
      status: 'proposed',
      sectionId: 'sec_2',
      sectionHeading: '机制',
      paragraphId: 'blk_2',
      quote: '身体重新变红。',
      start: 5,
      end: 12,
      citationId: null,
      comment: '写清楚要多久。',
      createdAt: '2026-11-18T08:00:00.000Z',
      attempts: 1,
      error: null,
      note: null,
      proposal: {
        id: 'prop_1',
        before: '血液回流后身体重新变红。[3]',
        after: '血液回流后身体重新变红。[3]醒来几分钟内就会变红。[3]',
        summary: '补上时间',
        citations: [summary(3, 'conversation', '读书话题')],
        stale: false,
      },
    },
    {
      id: 'sug_2',
      kind: 'comment',
      status: 'working',
      sectionId: 'sec_lead',
      sectionHeading: null,
      paragraphId: 'blk_1',
      quote: '这种做法在两栖类里少见。',
      start: 15,
      end: 27,
      citationId: null,
      comment: '少见到什么程度？',
      createdAt: '2026-11-18T08:00:00.000Z',
      attempts: 1,
      error: null,
      note: null,
      proposal: null,
    },
  ],
};

let posts: { url: string; body: Record<string, unknown> }[] = [];

function installFetch(page: unknown = PAGE) {
  posts = [];
  globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown, status = 200) =>
      Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return json({ suggestion: SUGGESTIONS.suggestions[0] });
    }
    if (url.includes('/wiki/pages/pg_frog/suggestions')) return json(SUGGESTIONS);
    if (url.includes('/wiki/pages/pg_frog')) return json(page);
    if (url.includes('/wiki/citations/')) {
      const id = decodeURIComponent(url.split('/wiki/citations/')[1]!);
      return DETAILS[id] ? json(DETAILS[id]) : json({ error: 'not-found' }, 404);
    }
    if (url.includes('/wiki/library/paragraph')) return json({ docId: 'doc1', n: 5, total: 9, text: 'P5' });
    if (url.includes('/wiki/library/doc/doc1')) return json(SOURCE);
    if (url.includes('/wiki/network')) return json(NETWORK);
    if (url.includes('/wiki/pages')) return json(LIST);
    return json({ error: 'not-found' }, 404);
  }) as unknown as typeof fetch;
}

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <WikiPage />
    </MemoryRouter>,
  );
}

describe('WikiPage', () => {
  it('shows the people and events the page names under the related topics, each opening its Chronicle page', async () => {
    installFetch({
      ...PAGE,
      sidebar: {
        ...PAGE.sidebar,
        entities: [
          { entityId: 41, kind: 'entity', type: 'person', name: '示例师傅', note: '推荐了这篇文章' },
          {
            entityId: 77,
            kind: 'occurrence',
            type: 'occurrence',
            name: '木工课结课展（2026-10-18）',
            note: '引出这次讨论',
          },
        ],
      },
    });
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    const side = document.querySelector('[data-wiki-sidebar]') as HTMLElement;
    const sections = Array.from(side.querySelectorAll('[data-wiki-side]')).map((node) =>
      node.getAttribute('data-wiki-side'),
    );
    expect(sections.slice(0, 2)).toEqual(['related', 'entities']);
    const block = side.querySelector('[data-wiki-side="entities"]') as HTMLElement;
    expect(within(block).getByRole('heading', { name: '相关的人和事' })).toBeInTheDocument();
    expect(within(block).getByRole('link', { name: '示例师傅' })).toHaveAttribute('href', '/m/chronicle/entity/41');
    expect(within(block).getByRole('link', { name: '木工课结课展（2026-10-18）' })).toHaveAttribute(
      'href',
      '/m/chronicle/occurrence/77',
    );
    expect(within(block).getByText('人物')).toBeInTheDocument();
    expect(within(block).getByText('发生的事')).toBeInTheDocument();
    expect(within(block).getByText('推荐了这篇文章')).toBeInTheDocument();
  });

  it('leaves the people and events block out when the page names none', async () => {
    installFetch({ ...PAGE, sidebar: { ...PAGE.sidebar, entities: [] } });
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    expect(document.querySelector('[data-wiki-side="entities"]')).toBeNull();
  });

  it('opens a library citation in place and steps to the next paragraph', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog');
    expect(await screen.findByRole('heading', { name: '玻璃蛙' })).toBeInTheDocument();
    expect(screen.getByText('glass frog，11 月 14 日更新，谈到 2 次')).toBeInTheDocument();
    expect(screen.getByText('11 月 14 日建立，改过 2 次')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '出处 1' })[0]!);
    const panel = await screen.findByText('Sleeping glass frogs move most red cells into the liver.');
    const card = panel.closest('[data-citation-panel]') as HTMLElement;
    expect(within(card).getByText('Invented article，第 5 段')).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: /打开原文/ })).toHaveAttribute(
      'href',
      '/m/wiki?doc=doc1&p=4&from=pg_frog',
    );
    fireEvent.click(within(card).getByRole('button', { name: '下一段' }));
    expect(await within(card).findByText('P5')).toBeInTheDocument();
    expect(within(card).getByText('Invented article，第 6 段')).toBeInTheDocument();
  });

  it('shows a conversation without the full-conversation link once its store is gone, with you and the assistant', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog&cite=cit_3&at=blk_2');
    const card = (await screen.findByText('把红细胞收进肝脏。')).closest('[data-citation-panel]') as HTMLElement;
    expect(within(card).getByText('你')).toBeInTheDocument();
    expect(within(card).getByText('助手')).toBeInTheDocument();
    expect(within(card).queryByText('完整对话')).toBeNull();
  });

  it('opens every paragraph a sentence cites from one article, each with its own position and links', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    const lead = document.querySelector('[data-paragraph="blk_1"]') as HTMLElement;
    expect(within(lead).getAllByRole('button', { name: '出处 1' })).toHaveLength(1);
    fireEvent.click(within(lead).getByRole('button', { name: '出处 1' }));
    await screen.findByText('The liver returns the cells.');
    const cards = [...document.querySelectorAll('[data-citation-panel]')] as HTMLElement[];
    expect(cards).toHaveLength(3);
    expect(within(cards[0]!).getByText('Invented article，第 5 段')).toBeInTheDocument();
    expect(within(cards[1]!).getByText('Invented article，第 7 段')).toBeInTheDocument();
    expect(within(cards[2]!).getByText('Invented article，第 8 段')).toBeInTheDocument();
    expect(within(cards[1]!).getByText('They wake at dusk.')).toBeInTheDocument();
    expect(within(cards[2]!).getByRole('link', { name: /打开原文/ })).toHaveAttribute(
      'href',
      '/m/wiki?doc=doc1&p=7&from=pg_frog',
    );
    expect(within(cards[1]!).getByRole('button', { name: '下一段' })).toBeInTheDocument();
  });

  it('shows one card for a source a sentence cites twice and keeps different sources apart', async () => {
    const conversation = summary(3, 'conversation', '读书话题', '2026-11-10T09:01:00.000Z');
    const general = summary(2, 'unsourced', '讨论时补充的一般知识');
    const page = {
      ...PAGE,
      sections: [
        PAGE.sections[0],
        {
          ...PAGE.sections[1]!,
          paragraphs: [
            {
              ...PAGE.sections[1]!.paragraphs[0]!,
              segments: [
                { text: '血液回流后身体重新变红。' },
                { citation: conversation },
                { citation: conversation },
                { text: '醒来几分钟内就会变红。' },
                { citation: general },
                { citation: conversation },
              ],
            },
          ],
        },
      ],
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    installFetch(page);
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    const body = document.querySelector('[data-paragraph="blk_2"]') as HTMLElement;
    expect(within(body).getAllByRole('button', { name: '出处 3' })).toHaveLength(2);
    expect(within(body).getAllByRole('button', { name: '出处 2' })).toHaveLength(1);
    fireEvent.click(within(body).getAllByRole('button', { name: '出处 3' })[0]!);
    await screen.findByText('把红细胞收进肝脏。');
    expect(document.querySelectorAll('[data-citation-panel]')).toHaveLength(1);
    expect(errors.mock.calls.some((call) => String(call[0]).includes('same key'))).toBe(false);
  });

  it('shows one card for an address that names a citation twice', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog&cite=cit_3,cit_3&at=blk_2');
    await screen.findByText('把红细胞收进肝脏。');
    expect(document.querySelectorAll('[data-citation-panel]')).toHaveLength(1);
  });

  it('opens both paragraphs a question cites from one article', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    fireEvent.click(within(screen.getByText(/血藏在哪里/)).getByRole('button', { name: '出处 1' }));
    await screen.findByText('Sleeping glass frogs move most red cells into the liver.');
    await screen.findByText('They wake at dusk.');
    expect(document.querySelectorAll('[data-citation-panel]')).toHaveLength(2);
  });

  it('marks general knowledge as having no source yet', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    expect(screen.getAllByText('尚无出处').length).toBeGreaterThan(0);
    const answered = screen.getByText(/血藏在哪里/);
    expect(within(answered).getAllByRole('button', { name: '出处 1' })).toHaveLength(1);
  });

  it('shows related topics with reasons, open questions and the times the topic came up beside the text', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    const side = document.querySelector('[data-wiki-sidebar]') as HTMLElement;
    const related = side.querySelector('[data-wiki-side="related"]') as HTMLElement;
    expect(within(related).getByRole('link', { name: /看整张网络/ })).toHaveAttribute('href', '/m/wiki?focus=pg_frog');
    expect(within(related).getByText('同样靠改变血液分布变透明')).toBeInTheDocument();
    const mini = related.querySelector('[data-wiki-mini-network]') as HTMLElement;
    expect(mini.querySelectorAll('[data-mini-point="1"]')).toHaveLength(1);
    expect(mini.querySelectorAll('[data-mini-point="2"]')).toHaveLength(1);
    const open = side.querySelector('[data-wiki-side="open"]') as HTMLElement;
    expect(within(open).getByText('为什么不会凝血？')).toBeInTheDocument();
    expect(within(open).getByText('11 月 14 日提出')).toBeInTheDocument();
    expect(within(open).queryByText('血藏在哪里？')).toBeNull();
    const talks = side.querySelector('[data-wiki-side="mentions"]') as HTMLElement;
    expect(
      within(talks).getByText('11 月 14 日，读书话题、问答话题，《Invented Magazine》11 月刊'),
    ).toBeInTheDocument();
    expect(within(talks).getByText('11 月 10 日，《Invented Magazine》')).toBeInTheDocument();
    expect(within(talks).getAllByRole('link', { name: /回到这段对话/ })).toHaveLength(1);
    expect(within(talks).getByRole('link', { name: /回到这段对话/ })).toHaveAttribute(
      'href',
      '/sessions?session=sess-1&messageId=msg-9',
    );
    expect(screen.queryByText(/为什么不会凝血？未回答/)).toBeNull();
  });

  it('keeps sentence endings when several backfilled questions appear in one mention', async () => {
    installFetch({
      ...PAGE,
      sidebar: {
        ...PAGE.sidebar,
        mentions: [{ ...PAGE.sidebar.mentions[0], summaries: ['为什么？', '说明。', '补充', '下一问？'] }],
      },
    });
    renderAt('/m/wiki?page=pg_frog');
    expect(await screen.findByText('为什么？说明。补充；下一问？')).toBeInTheDocument();
  });

  it('lights up the page under the pointer in the network and keeps pages without lines', async () => {
    installFetch();
    renderAt('/m/wiki');
    await screen.findByText('4 页，2 条连线，最近更新在前');
    const network = document.querySelector('[data-wiki-network]') as HTMLElement;
    const point = (id: string) => network.querySelector(`[data-network-point="${id}"]`) as HTMLElement;
    expect(point('pg_frog').dataset.state).toBe('active');
    expect(point('pg_other').dataset.state).toBe('near');
    expect(point('pg_alone').dataset.state).toBe('quiet');
    expect(within(point('pg_frog')).getByText('谈到 3 次')).toBeInTheDocument();
    expect(within(network).getByText('同样靠改变血液分布变透明')).toBeInTheDocument();
    fireEvent.mouseEnter(document.querySelector('[data-wiki-row="pg_far"]') as HTMLElement);
    expect(point('pg_far').dataset.state).toBe('active');
    expect(point('pg_other').dataset.state).toBe('near');
    expect(point('pg_frog').dataset.state).toBe('quiet');
    expect(document.querySelector('[data-wiki-row="pg_far"]')).toHaveAttribute('data-active', 'true');
  });

  it('comes back from a page with that page lit up', async () => {
    installFetch();
    renderAt('/m/wiki?focus=pg_other');
    await screen.findByText('4 页，2 条连线，最近更新在前');
    const network = document.querySelector('[data-wiki-network]') as HTMLElement;
    expect((network.querySelector('[data-network-point="pg_other"]') as HTMLElement).dataset.state).toBe('active');
    expect(document.querySelectorAll('[data-network-note="lit"]')).toHaveLength(2);
  });

  it('stops the source reader at the cited paragraph and lists where pages cite it', async () => {
    installFetch();
    renderAt('/m/wiki?doc=doc1&p=4&from=pg_frog');
    const focus = (await screen.findByText('Sleeping glass frogs move most red cells into the liver.')).closest(
      '[data-source-paragraph]',
    ) as HTMLElement;
    expect(focus.className).toContain('bg-item-current');
    expect(within(focus).getByRole('link', { name: '被“玻璃蛙”的导语引用' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /玻璃蛙，导语/ })).toHaveAttribute('aria-current', 'true');
  });
});

describe('WikiPage comment mode', () => {
  it('underlines the commented passages and shows the comment column in place of the side column', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog&mode=annotate');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    const column = (await screen.findByText('1 条等你确认，1 条 Soul 在改')).closest('aside') as HTMLElement;
    expect(within(column).getByText('机制：“身体重新变红。”')).toBeInTheDocument();
    expect(within(column).getByText('写清楚要多久。')).toBeInTheDocument();
    expect(within(column).getByText('醒来几分钟内就会变红。[3]')).toHaveClass('text-positive');
    expect(within(column).getByText('依据 [3]')).toBeInTheDocument();
    expect(within(column).getByText('Soul 在改')).toBeInTheDocument();
    expect(within(column).getByText('导语：“这种做法在两栖类里少见。”')).toBeInTheDocument();
    expect(document.querySelector('[data-wiki-side="mentions"]')).toBeNull();
    const underlined = [...document.querySelectorAll('[data-paragraph] .underline')].map((node) => node.textContent);
    expect(underlined).toEqual(['这种做法在两栖类里少见。', '身体重新变红。']);
    expect(screen.getByRole('button', { name: /提意见\s*2/ })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(column).getByRole('button', { name: '接受' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toContain('/wiki/suggestions/sug_1/accept');
    expect(posts[0]!.body).toMatchObject({ proposalId: 'prop_1' });
    expect(typeof posts[0]!.body.requestId).toBe('string');

    fireEvent.click(screen.getByRole('button', { name: '阅读' }));
    expect(await screen.findByText('谈到过的几次')).toBeInTheDocument();
    expect(screen.queryByText('写清楚要多久。')).toBeNull();
    expect(document.querySelectorAll('[data-paragraph] .underline')).toHaveLength(0);
  });

  it('opens a comment on a clicked sentence and submits it with the passage', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog&mode=annotate');
    await screen.findByText('1 条等你确认，1 条 Soul 在改');
    fireEvent.mouseUp(screen.getByText('玻璃蛙睡觉时把红细胞藏进肝脏。'));
    expect(await screen.findByText('导语：“玻璃蛙睡觉时把红细胞藏进肝脏。”')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: '写下你对这句话的意见' }), {
      target: { value: '肝脏是哪一部分？' },
    });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toContain('/wiki/pages/pg_frog/suggestions');
    expect(posts[0]!.body).toMatchObject({
      kind: 'comment',
      paragraphId: 'blk_1',
      start: 0,
      end: 15,
      comment: '肝脏是哪一部分？',
    });
  });

  it('asks Soul to find a source for an unsourced source and opens comment mode', async () => {
    installFetch();
    renderAt('/m/wiki?page=pg_frog');
    await screen.findByRole('heading', { name: '玻璃蛙' });
    fireEvent.click(screen.getByRole('button', { name: '找出处' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toMatchObject({ kind: 'find-source', citationId: 'cit_2' });
    expect(await screen.findByText('1 条等你确认，1 条 Soul 在改')).toBeInTheDocument();
  });
});
