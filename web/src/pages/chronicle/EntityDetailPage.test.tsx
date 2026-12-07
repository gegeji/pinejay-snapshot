import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import EntityDetailPage from './EntityDetailPage';
import { periodBars } from './entityPeriods';
import type { Statement } from './statementRead';
import { webI18n } from '../../i18n';

const statement = (id: number, kind: string, content: string): Statement => ({
  id,
  fragment_id: 900 + id,
  subject_id: 2,
  kind,
  content,
  said_at: '2026-08-12',
  rank: 'normal',
  excerpt: `原话 ${id}`,
});

const profile = {
  view: 'profile',
  entity: { id: 2, display_name: '示例小满', type: 'person', first_said_at: '2026-03-14', last_said_at: '2026-10-12' },
  names: [],
  gender: null,
  kinship: null,
  statement_count: 16,
  attributes: [],
  incoming: [],
  facts: [],
  happened: [],
  views: [],
  plans: [],
  mentioned_in: [],
  occurrences: [],
  counts: { fact: 12, happened: 0, view: 3, plan: 0, mentioned_in: 1, occurrences: 0 },
};

const suspect = (id: number, statement: number, group: string, rest: Record<string, unknown> = {}) => ({
  record_id: id,
  check_kind: 'suspect:screen',
  target_type: 'statement',
  target_id: String(statement),
  verdict: 'fix',
  checked_at: '2026-10-18T09:00:00Z',
  case_id: id,
  case_state: 'cleared',
  board_group: group,
  step: 'content',
  case_detail: JSON.stringify({ statements: [statement], entities: [2], proposal: null, review: null }),
  ...rest,
});

const checks = {
  entity_id: 2,
  sections: [
    {
      heading: 'Counts',
      table: {
        columns: [],
        rows: [
          { state: 'with_user', n: 1 },
          { state: 'upheld', n: 1 },
        ],
      },
    },
    {
      heading: 'Findings',
      table: {
        columns: [],
        rows: [
          suspect(5, 41, 'with_user', {
            verdict: 'ask',
            case_state: 'asked',
            note: '示例发现：日期先后颠倒',
            request_id: 31,
          }),
          suspect(4, 40, 'upheld', { verdict: 'fine', checked_at: '2026-10-17T09:00:00Z' }),
        ],
      },
    },
    { heading: 'Findings page', table: { columns: [], rows: [{ limit: 200, offset: 0, total: 2 }] } },
  ],
};

const questions = {
  columns: [],
  rows: [{ id: 31, question: '示例问题：排行有两种说法', created_at: '2026-09-21 10:00', total_count: 1 }],
};

let periods: Statement[] = [];
const period = (
  id: number,
  attribute: string,
  from: string,
  to: string | null,
  ended = 0,
  object?: string,
): Statement => ({
  ...statement(id, 'fact', `${attribute} ${from}`),
  attribute,
  value: `值 ${id}`,
  valid_from: from,
  valid_to: to,
  ended,
  ...(object ? { object_id: 50 + id, object } : {}),
});

function sectionPage(url: URL) {
  const section = url.pathname.split('/').at(-1)!;
  const offset = Number(url.searchParams.get('offset'));
  const limit = Number(url.searchParams.get('limit'));
  const total = profile.counts[section as keyof typeof profile.counts] ?? 0;
  const rows = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) =>
    statement(offset + i + 1, section, `${section} 第 ${offset + i + 1} 条`),
  );
  return { view: 'profile-section', section, rows, total, limit, offset, has_more: offset + rows.length < total };
}

function stubFetch() {
  const fetch = vi.fn(async (raw: string) => {
    const url = new URL(raw, 'http://panel.test');
    const payload = url.pathname.includes('/wiki-topics/')
      ? { topics: wikiTopics }
      : url.pathname.includes('/sections/')
        ? sectionPage(url)
        : url.pathname.includes('/statement-timeline')
          ? {
              view: 'timeline',
              range: { from: null, to: null },
              occurrences: [],
              periods,
              unfiled: [],
              truncated: false,
            }
          : url.pathname.includes('/checks/entities/')
            ? checks
            : url.pathname.includes('/clarification-requests')
              ? questions
              : profile;
    return { ok: true, json: async () => ({ ok: true, payload }) };
  });
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

const fetched = (fetch: ReturnType<typeof stubFetch>) => fetch.mock.calls.map(([url]) => String(url));

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

let wikiTopics: unknown[] = [];

beforeEach(async () => {
  periods = [];
  wikiTopics = [];
  await webI18n.changeLanguage('zh-CN');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('EntityDetailPage summary', () => {
  it('shows the summary section only when the entity has one, and never on a past day', async () => {
    const original = (profile as Record<string, unknown>).summary;
    try {
      (profile as Record<string, unknown>).summary = null;
      stubFetch();
      const first = renderAt('/m/chronicle/entity/3');
      await screen.findByText('示例小满');
      expect(screen.queryByRole('heading', { name: '概要' })).toBeNull();
      first.unmount();
      (profile as Record<string, unknown>).summary = {
        text: '示例小满是示例杭州的自由插画师。',
        generated_at: '2026-10-30T03:12:00Z',
        model: null,
        based_on_count: 42,
        statement_ids: [1],
        regenerating: false,
      };
      stubFetch();
      const second = renderAt('/m/chronicle/entity/2');
      expect(await screen.findByRole('heading', { name: '概要' })).toBeInTheDocument();
      expect(screen.getByText('示例小满是示例杭州的自由插画师。')).toBeInTheDocument();
      second.unmount();
      stubFetch();
      renderAt('/m/chronicle/entity/2?as_of=2026-06-30');
      await screen.findByText('示例小满');
      expect(screen.queryByRole('heading', { name: '概要' })).toBeNull();
    } finally {
      (profile as Record<string, unknown>).summary = original;
    }
  });
});

describe('EntityDetailPage v2', () => {
  it('lists occupation, residence and partner on the field card between the names and the dates, and leaves out an attribute that has no value', async () => {
    const original = profile.attributes;
    const originalIncoming = profile.incoming;
    profile.attributes = [
      {
        key: 'occupation',
        label: '职业',
        current: [{ ...period(1, 'occupation', '2024-05', null), value: '示例插画师' }],
        history: [],
        conflict: false,
      },
      {
        key: 'lives_in',
        label: '住在',
        current: [period(2, 'lives_in', '2025-09', null, 0, '示例杭州')],
        history: [],
        conflict: false,
      },
      { key: 'partner_of', label: '恋人', current: [], history: [], conflict: false },
    ] as unknown as typeof profile.attributes;
    profile.incoming = [
      {
        key: 'spouse_of',
        label: '配偶',
        current: [{ ...statement(9, 'fact', '关系'), subject_id: 77, subject: '示例伴侣' }],
        history: [],
        conflict: false,
      },
    ] as unknown as typeof profile.incoming;
    try {
      stubFetch();
      renderAt('/m/chronicle/entity/2');
      const occupation = await screen.findByText('职业', { selector: 'dt' });
      const card = occupation.closest('dl')!;
      expect(within(card).getByText('示例插画师')).toBeInTheDocument();
      expect(within(card).getByRole('link', { name: '示例杭州' })).toHaveAttribute('href', '/m/chronicle/entity/52');
      expect(within(card).queryByText('恋人')).toBeNull();
      expect(within(card).getByRole('link', { name: '示例伴侣' })).toHaveAttribute('href', '/m/chronicle/entity/77');
      const order = [...card.querySelectorAll('[data-entity-field]')].map((x) => x.getAttribute('data-entity-field'));
      expect(order).toEqual([
        'attribute:occupation',
        'attribute:lives_in',
        'attribute:spouse_of',
        'firstMentioned',
        'latest',
      ]);
    } finally {
      profile.attributes = original;
      profile.incoming = originalIncoming;
    }
  });

  it('shows each statement kind with its total and pages through it', async () => {
    const fetch = stubFetch();
    renderAt('/m/chronicle/entity/2');
    const tabs = await screen.findByRole('tablist', { name: '陈述' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['事实12', '看法3', '提到它的陈述1']);
    expect(await screen.findByText('第 1 至 10 条，共 12 条')).toBeInTheDocument();
    expect(screen.getByText('fact 第 1 条')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('第 11 至 12 条，共 12 条')).toBeInTheDocument();
    expect(fetched(fetch)).toContain('/api/chronicle/profiles/2/sections/fact?limit=10&offset=10');
    fireEvent.click(within(tabs).getByRole('tab', { name: /看法/ }));
    expect(await screen.findByText('第 1 至 3 条，共 3 条')).toBeInTheDocument();
    expect(fetched(fetch)).toContain('/api/chronicle/profiles/2/sections/view?limit=10&offset=0');
  });

  it('aligns each statement tab label and its count on the text baseline', async () => {
    stubFetch();
    renderAt('/m/chronicle/entity/2');
    const tabs = await screen.findByRole('tablist', { name: '陈述' });
    for (const tab of within(tabs).getAllByRole('tab')) {
      expect(tab).toHaveClass('items-baseline');
      expect(tab).not.toHaveClass('flex');
    }
    const count = within(within(tabs).getByRole('tab', { name: /事实/ })).getByText('12');
    expect(count).toHaveClass('tabular-nums');
  });

  it('lists asked questions only at the top and counts the statements by conclusion on the right', async () => {
    const fetch = stubFetch();
    renderAt('/m/chronicle/entity/2');
    await screen.findByRole('heading', { name: '核查情况' });
    expect(fetched(fetch)).toContain('/api/chronicle/checks/entities/2?limit=200&offset=0');
    const questionsSection = (await screen.findByRole('heading', { name: '待处理的问题' })).closest('section')!;
    expect(within(questionsSection).getByRole('link', { name: /示例问题：排行有两种说法/ })).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications/31',
    );
    expect(screen.getAllByText('示例问题：排行有两种说法')).toHaveLength(1);
    const questionText = screen.getByText('示例问题：排行有两种说法');
    expect(questionText).toHaveClass('truncate', 'md:whitespace-normal');
    expect(questionText).toHaveAttribute('title', '示例问题：排行有两种说法');
    const checksSection = screen.getByRole('heading', { name: '核查情况' }).closest('section')!;
    expect(within(checksSection).getByText('2 条核查发现')).toBeInTheDocument();
    expect(within(checksSection).queryByRole('button')).toBeNull();
    expect(within(checksSection).queryByText('示例问题：排行有两种说法')).toBeNull();
  });

  it('shows the one-line warning for open requests above the list and not for a past day', async () => {
    stubFetch();
    const { container, unmount } = renderAt('/m/chronicle/entity/2');
    await screen.findByRole('heading', { name: '待处理的问题' });
    const warning = container.querySelector('[data-related-issues]')!;
    expect(warning).toHaveTextContent('1 条核查发现待处理：示例问题：排行有两种说法');
    expect(within(warning as HTMLElement).getByRole('link', { name: '查看核查' })).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications/31',
    );
    unmount();
    const past = renderAt('/m/chronicle/entity/2?as_of=2026-06-30');
    await screen.findByRole('status');
    expect(past.container.querySelector('[data-related-issues]')).toBeNull();
  });

  it('reads a past day with as_of and does not read checks or open questions', async () => {
    const fetch = stubFetch();
    renderAt('/m/chronicle/entity/2?as_of=2026-06-30');
    expect(await screen.findByText('第 1 至 10 条，共 12 条')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('2026-06-30');
    const urls = fetched(fetch);
    expect(urls).toContain('/api/chronicle/profiles/2?as_of=2026-06-30&lang=zh-CN');
    expect(urls).toContain('/api/chronicle/profiles/2/sections/fact?limit=10&offset=0&as_of=2026-06-30');
    expect(urls.some((url) => url.includes('/checks/'))).toBe(false);
    expect(urls.some((url) => url.includes('/clarification-requests'))).toBe(false);
    expect(screen.queryByRole('heading', { name: '核查情况' })).toBeNull();
    expect(screen.getByRole('button', { name: '改看其他日期' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '回到现在' }));
    await waitFor(() => expect(fetched(fetch)).toContain('/api/chronicle/profiles/2?lang=zh-CN'));
    expect(await screen.findByRole('heading', { name: '核查情况' })).toBeInTheDocument();
  });

  it('opens the past-day picker from the foot of the page', async () => {
    stubFetch();
    renderAt('/m/chronicle/entity/2');
    fireEvent.click(await screen.findByRole('button', { name: '查看过去某天' }));
    fireEvent.change(screen.getByLabelText('截至日期'), { target: { value: '2026-05-01' } });
    expect(await screen.findByRole('button', { name: '回到现在' })).toBeInTheDocument();
  });

  it('places periods on one axis of years and draws an open one only through its start year', () => {
    const { first, last, bars } = periodBars(
      [
        period(1, 'school', '2017-09', '2021-06'),
        period(2, 'job', '2019', null, 1),
        period(3, 'city', '2025-09', null),
        period(4, 'city', null as unknown as string, '2020'),
      ],
      2026,
    );
    expect([first, last]).toEqual([2017, 2026]);
    expect(bars.map((b) => b.statement.id)).toEqual([1, 2, 3]);
    expect(bars[0]).toMatchObject({ offset: 8, closed: true });
    expect(bars[0]!.length).toBeCloseTo(46);
    expect(bars[1]).toMatchObject({ offset: 24, closed: false });
    expect(bars[1]!.length).toBeCloseTo(12);
    expect(bars[2]!.offset).toBeCloseTo(104);
    expect(bars[2]!.length).toBeCloseTo(4);
    expect(periodBars([], 2026).bars).toEqual([]);
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['1983', ['1983', '90', '95', '00', '05', '10', '15', '20', '2026']],
    ['1957', ['1957', '65', '70', '75', '80', '85', '90', '95', '00', '05', '10', '15', '20', '2026']],
    ['2025', ['2025', '2026']],
    ['2026', ['2026']],
  ])('labels round years on the %s axis, clear of the full end years', async (start, expected) => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe(target: Element) {
          this.callback([{ target, contentRect: { width: 800 } } as unknown as ResizeObserverEntry], this as never);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    periods = [period(1, 'job', start, null, 0)];
    stubFetch();
    renderAt('/m/chronicle/entity/2?as_of=2026-06-30');
    const panel = (await screen.findByRole('heading', { name: '时期' })).closest('section')!;
    const axis = panel.querySelector('[data-period-axis]') as HTMLElement;
    expect(axis.querySelectorAll('.border-l')).toHaveLength(2026 - Number(start) + 1);
    await waitFor(() => expect(axis.dataset.axisWidth).toBe('800'));
    const labels = Array.from(axis.querySelectorAll('[data-year-label]'));
    expect(labels.map((label) => label.textContent)).toEqual(expected);
    expect((labels.at(-1) as HTMLElement).style.right).toBe('0px');
  });

  it('shows no period panel when no statement has a period', async () => {
    stubFetch();
    renderAt('/m/chronicle/entity/2');
    await screen.findByText('第 1 至 10 条，共 12 条');
    expect(screen.queryByRole('heading', { name: '时期' })).toBeNull();
  });

  it('lists periods with their wording and passes as_of to the timeline read', async () => {
    periods = [
      period(1, 'school', '2017-09', '2021-06'),
      period(2, 'job', '2019', null, 1),
      period(3, 'partner', '2022-02', null, 0, '示例周'),
      period(4, 'side_job', '2024', null, 0),
    ];
    const fetch = stubFetch();
    renderAt('/m/chronicle/entity/2?as_of=2026-06-30');
    const panel = (await screen.findByRole('heading', { name: '时期' })).closest('section')!;
    expect(within(panel).getByText('4')).toBeInTheDocument();
    const wide = panel.querySelector('[data-layout="wide"]') as HTMLElement;
    expect(within(wide).getByText('2017-09 至 2021-06')).toBeInTheDocument();
    expect(within(wide).getByText('2019 起，已结束')).toBeInTheDocument();
    expect(within(wide).getByText('2022-02 起')).toBeInTheDocument();
    const bar = (text: string) => within(wide).getByText(text).parentElement!;
    expect(bar('2017-09 至 2021-06').className).toContain('pl-[10px]');
    expect(bar('2024 起').className).toContain('justify-end');
    expect(within(wide).getByRole('link', { name: '示例周' })).toHaveAttribute(
      'href',
      '/m/chronicle/entity/53?as_of=2026-06-30',
    );
    expect(within(wide).queryByText('side_job')).toBeNull();
    expect(within(wide).getAllByText('属性')).toHaveLength(4);
    expect(within(wide).getByText('2017')).toBeInTheDocument();
    expect(within(wide).getByText('2026')).toBeInTheDocument();
    expect(within(wide).getByText('21')).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: /在时间线中查看/ })).toHaveAttribute(
      'href',
      '/m/chronicle/timeline?entity_id=2&as_of=2026-06-30',
    );
    expect(fetched(fetch)).toContain('/api/chronicle/statement-timeline?entity_id=2&as_of=2026-06-30');
  });
});

describe('EntityDetailPage topics it came up in', () => {
  it('lists the topic pages that name the entity under its events, each opening the page, and nothing without one', async () => {
    wikiTopics = [
      {
        pageId: 'pg_starter',
        title: '天然酵种的喂养比例',
        note: '建议先按一比一比一喂养，稳定后再调',
        updatedAt: '2026-08-29T08:00:00.000Z',
      },
      {
        pageId: 'pg_crumb',
        title: '面包组织的气孔',
        note: '在课上讲过冷藏发酵',
        updatedAt: '2026-08-27T08:00:00.000Z',
      },
    ];
    stubFetch();
    renderAt('/m/chronicle/entity/7');
    const section = (await screen.findByText('谈到过的主题')).closest('[data-wiki-topics]') as HTMLElement;
    expect(within(section).getByRole('link', { name: '天然酵种的喂养比例' })).toHaveAttribute(
      'href',
      '/m/wiki?page=pg_starter',
    );
    expect(within(section).getByText('建议先按一比一比一喂养，稳定后再调')).toBeInTheDocument();
    expect(within(section).getByText('2026-08-29')).toBeInTheDocument();
    cleanup();
    wikiTopics = [];
    stubFetch();
    renderAt('/m/chronicle/entity/7');
    await screen.findAllByText(/./);
    expect(document.querySelector('[data-wiki-topics]')).toBeNull();
  });
});

describe('EntityDetailPage checks card', () => {
  it('counts the findings by handling and marks each statement on screen with its own result', async () => {
    const saved = { attributes: profile.attributes, incoming: profile.incoming, sections: checks.sections };
    try {
      Object.assign(profile, {
        attributes: [
          {
            key: 'occupation',
            label: '职业',
            current: [statement(7, 'fact', '示例职业'), statement(8, 'fact', '示例兼职')],
            history: [statement(9, 'fact', '示例旧职业')],
            conflict: false,
          },
        ],
        incoming: [],
      });
      checks.sections = [
        {
          heading: 'Counts',
          table: {
            columns: [],
            rows: [
              { state: 'fixed', n: 2 },
              { state: 'upheld', n: 3 },
              { state: 'shelved', n: 1 },
            ],
          },
        },
        {
          heading: 'Findings',
          table: {
            columns: [],
            rows: [
              suspect(23, 7, 'fixed', { case_state: 'fixed', request_id: 70 }),
              suspect(22, 8, 'shelved', { verdict: 'ask', case_state: 'failed' }),
              suspect(21, 9, 'upheld', { verdict: 'fine' }),
            ],
          },
        },
        { heading: 'Findings page', table: { columns: [], rows: [{ limit: 200, offset: 0, total: 6 }] } },
      ] as typeof checks.sections;
      const fetch = stubFetch();
      renderAt('/m/chronicle/entity/2');
      await screen.findByRole('heading', { name: '核查情况' });
      const url = fetched(fetch).find((u) => u.startsWith('/api/chronicle/checks/entities/2?'))!;
      expect(new URL(url, 'http://panel.test').searchParams.get('statement_ids')).toBeNull();
      const card = document.querySelector('[data-entity-checks]')!;
      expect(card).toHaveTextContent('6 条核查发现');
      expect(card.querySelector('[data-card-row="fixed"]')).toHaveTextContent('2');
      expect(card.querySelector('[data-card-row="upheld"]')).toHaveTextContent('3');
      expect(card.querySelector('[data-card-row="shelved"]')).toHaveTextContent('1');
      expect(card.querySelector('[data-card-row="with_user"]')).toBeNull();
      expect(card).toHaveTextContent('片段初筛');
      expect(within(card as HTMLElement).queryByRole('link')).toBeNull();
      const marks = [...document.querySelectorAll('[data-check-summary]')].map((n) =>
        n.getAttribute('data-check-summary'),
      );
      expect(marks).toEqual(expect.arrayContaining(['verified', 'unproven']));
    } finally {
      Object.assign(profile, { attributes: saved.attributes, incoming: saved.incoming });
      checks.sections = saved.sections;
    }
  });
});
