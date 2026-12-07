import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import LegacyEventPage from './LegacyEventPage';
import EntityDetailPage from './EntityDetailPage';
import StatementsPage from './StatementsPage';
import type { Statement } from './statementRead';
import StatementSearchPage from './StatementSearchPage';
import OccurrencePage from './OccurrencePage';
import DayPage from './DayPage';
import { EntityFilter } from './statementRead';
import { setupChronicleTestDb, teardownChronicleTestDb } from '../../../../src/extensions/chronicle/db/test-support';
import { getWritableDb } from '../../../../src/extensions/chronicle/db/connection';
import { addStatements } from '../../../../src/extensions/chronicle/db/statements';
import { addOccurrence } from '../../../../src/extensions/chronicle/db/occurrences';
import { search } from '../../../../src/extensions/chronicle/db/queries';
import { viewProfile } from '../../../../src/extensions/chronicle/db/views';
import { checkLink } from '../../lib/url-contract';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const statement: Statement = {
  id: 4,
  fragment_id: 9,
  subject_id: 2,
  kind: 'view',
  content: '陈述内容',
  said_at: '2026-08-12',
  rank: 'normal',
};
const response = (payload: unknown) => ({ ok: true, json: async () => ({ ok: true, payload }) });
describe('reading pages use the new contracts', () => {
  it('shows entity-scoped findings and keeps individual check verdicts separate', async () => {
    const profile = {
      view: 'profile',
      entity: { id: 2, display_name: '小林老师', type: 'person' },
      names: [],
      gender: null,
      kinship: null,
      statement_count: 3,
      attributes: [
        {
          key: 'occupation',
          label: '职业',
          current: [
            { ...statement, id: 4, kind: 'fact', content: '日语教师', hedged: 0 },
            { ...statement, id: 5, kind: 'fact', content: '口译员' },
          ],
          history: [],
          conflict: false,
        },
      ],
      facts: [],
      happened: [],
      views: [],
      plans: [],
      occurrences: [],
    };
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      response(
        url.includes('/checks/entities/')
          ? {
              sections: [
                {
                  heading: 'Counts',
                  table: {
                    columns: [],
                    rows: [
                      { state: 'upheld', n: 1 },
                      { state: 'with_user', n: 1 },
                    ],
                  },
                },
                {
                  heading: 'Findings',
                  table: {
                    columns: [],
                    rows: [
                      {
                        record_id: 7,
                        check_kind: 'suspect:screen',
                        target_id: '4',
                        verdict: 'fine',
                        checked_at: '2026-09-02T08:00:00Z',
                        board_group: 'upheld',
                        case_detail: JSON.stringify({ statements: [4], entities: [2], proposal: null, review: null }),
                      },
                      {
                        record_id: 8,
                        check_kind: 'suspect:rule',
                        target_id: '4',
                        verdict: 'ask',
                        checked_at: '2026-09-02T08:00:00Z',
                        board_group: 'with_user',
                        request_id: 5,
                        note: '两条记录的出生年份不同',
                        case_detail: JSON.stringify({ statements: [4], entities: [2], proposal: null, review: null }),
                      },
                    ],
                  },
                },
                { heading: 'Findings page', table: { columns: [], rows: [{ limit: 200, offset: 0, total: 2 }] } },
              ],
            }
          : profile,
      ),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/entity/2']}>
        <Routes>
          <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const checks = (await screen.findByRole('heading', { name: '核查情况' })).closest('section')!;
    expect(await within(checks).findByText('2 条核查发现')).toBeTruthy();
    expect(screen.getByRole('link', { name: '实体' })).toHaveAttribute('href', '/m/chronicle/entities');
    expect(document.querySelectorAll('[data-check-summary="asking"]').length).toBeGreaterThan(0);
    const lines = document.querySelector('[data-check-lines]') as HTMLElement;
    expect(
      within(lines)
        .getByRole('link', { name: /片段初筛：查证后成立，2026-09-02/, hidden: true })
        .getAttribute('href'),
    ).toBe('/m/chronicle/system-checks');
    expect(
      within(lines)
        .getByRole('link', { name: /规则扫描：等你回答，2026-09-02/, hidden: true })
        .getAttribute('href'),
    ).toBe('/m/chronicle/clarifications/5');
    cleanup();
    vi.mocked(fetch).mockClear();
    render(
      <MemoryRouter initialEntries={['/m/chronicle/entity/2?as_of=2026-08-01']}>
        <Routes>
          <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: '回到现在' });
    expect(screen.queryByRole('heading', { name: '核查情况' })).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/checks/entities/'))).toBe(false);
  });
  it('lists only the basic fields an entity type has and hides the empty ones', async () => {
    const base = {
      view: 'profile',
      statement_count: 1,
      attributes: [],
      facts: [],
      happened: [],
      views: [],
      plans: [],
      occurrences: [],
    };
    const show = async (profile: Record<string, unknown>) => {
      cleanup();
      globalThis.fetch = vi
        .fn()
        .mockImplementation(async (url: string) =>
          response(url.includes('/checks/entities/') ? { sections: [] } : { ...base, ...profile }),
        );
      render(
        <MemoryRouter initialEntries={['/m/chronicle/entity/7']}>
          <Routes>
            <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByRole('heading', { name: String((profile.entity as { display_name: string }).display_name) });
      return [...document.querySelectorAll('[data-entity-field]')].map((el) => el.getAttribute('data-entity-field'));
    };
    expect(
      await show({
        entity: { id: 7, display_name: '示例广场', type: 'place', first_said_at: null, last_said_at: '2026-10-17' },
        names: [{ name: '示例广场', perspective_id: null, perspective: null }],
        gender: { value: '男', source: 'statement' },
        kinship: { term: '舅舅', path: [] },
      }),
    ).toEqual(['latest']);
    expect(screen.queryByText('性别')).toBeNull();
    expect(screen.queryByText('亲属称谓')).toBeNull();
    expect(screen.queryByText('未记录')).toBeNull();
    expect(screen.queryByRole('heading', { name: '档案' })).toBeNull();
    expect(
      await show({
        entity: { id: 7, display_name: '示例丁', type: 'person', first_said_at: '2026-01-02', last_said_at: null },
        names: [
          { name: '示例丁', perspective_id: null, perspective: null },
          { name: '阿丁', perspective_id: null, perspective: null },
        ],
        gender: null,
        kinship: { term: '舅舅', path: [] },
      }),
    ).toEqual(['names', 'kinship', 'firstMentioned']);
    expect(screen.getByText('阿丁')).toBeTruthy();
    expect(screen.getByText('舅舅')).toBeTruthy();
    expect(screen.queryByText('未记录')).toBeNull();
  });
  it('looks up filter names in pages and preserves the selected numeric identity', async () => {
    const change = vi.fn();
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      const params = new URL(url, 'http://example.test').searchParams;
      return response({
        columns: [],
        rows:
          params.get('offset') === '50'
            ? [{ id: 78, display_name: '第 51 位人物' }]
            : Array.from({ length: 51 }, (_, i) => ({ id: i + 1, display_name: `人物 ${i + 1}` })),
      });
    });
    render(
      <MemoryRouter>
        <EntityFilter label="关于" value="" onChange={change} />
      </MemoryRouter>,
    );
    const dropdown = screen.getByText(/关于/).closest('details')!;
    dropdown.open = true;
    fireEvent(dropdown, new Event('toggle'));
    await screen.findByRole('button', { name: '人物 1' });
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    fireEvent.click(await screen.findByRole('button', { name: '第 51 位人物' }));
    expect(change).toHaveBeenCalledWith('78');
    expect(dropdown.open).toBe(false);
    expect(document.activeElement).toBe(dropdown.querySelector('summary'));
  });
  it('uses consistent SVG triggers and preserves rank/date filters while closing and restoring focus', async () => {
    globalThis.fetch = vi
      .fn()
      .mockImplementation(async () =>
        response({ view: 'statements', rows: [statement], total: 101, offset: 50, limit: 50 }),
      );
    const { container } = render(
      <MemoryRouter initialEntries={['/m/chronicle/statements?offset=50&holder_id=3']}>
        <StatementsPage />
      </MemoryRouter>,
    );
    await screen.findByText('陈述内容');
    const summaries = container.querySelectorAll('.chronicle-filter > summary');
    expect(summaries).toHaveLength(5);
    for (const summary of summaries) {
      expect(summary.querySelectorAll('svg')).toHaveLength(1);
      expect(summary.textContent).not.toMatch(/[⌄▾▼]/);
    }
    const state = screen.getByLabelText('记录状态');
    const stateDropdown = state.closest('details')!;
    stateDropdown.open = true;
    fireEvent(stateDropdown, new Event('toggle'));
    fireEvent.click(screen.getByRole('button', { name: '优先采信' }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/chronicle/statements?limit=50&holder_id=3&rank=preferred',
        expect.anything(),
      ),
    );
    expect(stateDropdown.open).toBe(false);
    expect(state).toHaveTextContent('优先采信');
    expect(document.activeElement).toBe(state);

    const date = screen.getByLabelText('提及时间');
    const dateDropdown = date.closest('details')!;
    dateDropdown.open = true;
    fireEvent(dateDropdown, new Event('toggle'));
    fireEvent.change(screen.getByLabelText('提及时间起'), { target: { value: '2026-09-01' } });
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/chronicle/statements?limit=50&holder_id=3&since=2026-09-01&rank=preferred',
        expect.anything(),
      ),
    );
    expect(date).toHaveTextContent('2026-09-01');
    fireEvent.keyDown(screen.getByLabelText('提及时间起'), { key: 'Escape' });
    expect(dateDropdown.open).toBe(false);
    expect(document.activeElement).toBe(date);
    dateDropdown.open = true;
    fireEvent(dateDropdown, new Event('toggle'));
    await waitFor(() => expect(dateDropdown.open).toBe(true));
    fireEvent.pointerDown(screen.getByRole('heading', { name: '陈述' }));
    expect(dateDropdown.open).toBe(false);
  });
  it('navigates between recorded days without inventing source times from ingestion', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      response({
        view: 'day',
        date: url.endsWith('2026-08-13') ? '2026-08-13' : '2026-08-12',
        previous: '2026-08-09',
        next: '2026-08-13',
        fragments: [
          {
            id: 9,
            said_at: '2026-08-12',
            created_at: '2026-09-29 21:41',
            raw_text: '当日原文',
            statements: [],
            statement_note: '结束对话的回应',
          },
        ],
        occurrences: [],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/day/2026-08-12']}>
        <Routes>
          <Route path="/m/chronicle/day/:date" element={<DayPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('当日原文');
    expect(screen.queryByText(/21:41/)).not.toBeInTheDocument();
    expect(screen.getByText('结束对话的回应')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: '后一天 2026-08-13' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/chronicle/days/2026-08-13', expect.anything()));
  });
  it('asks for the open requests once on an entity page, without waiting for the profile', async () => {
    let answerProfile!: () => void;
    const profileHeld = new Promise<void>((resolve) => (answerProfile = resolve));
    const calls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      calls.push(url);
      if (url.includes('/profiles/')) {
        await profileHeld;
        return response({
          view: 'profile',
          entity: { id: 2, type: 'person', display_name: '示例人' },
          names: [],
          gender: null,
          attributes: [],
          facts: [],
          happened: [],
          views: [],
          plans: [],
          occurrences: [],
          kinship: null,
        });
      }
      if (url.includes('/clarification-requests'))
        return response({
          columns: ['id', 'question', 'total_count'],
          rows: [{ id: 5, question: '示例问题', total_count: 1 }],
        });
      return response({ sections: [] });
    });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/entity/2']}>
        <Routes>
          <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(calls.some((url) => url.includes('/clarification-requests'))).toBe(true));
    answerProfile();
    await screen.findAllByText(/示例问题/);
    expect(calls.filter((url) => url.includes('/clarification-requests'))).toHaveLength(1);
  });

  it('names a statement of what happened by its kind on the day page, not as an event', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () =>
      response({
        view: 'day',
        date: '2026-08-12',
        fragments: [
          {
            id: 9,
            said_at: '2026-08-12',
            raw_text: '当日原文',
            statements: [{ ...statement, kind: 'happened' }],
          },
        ],
        occurrences: [],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/day/2026-08-12']}>
        <Routes>
          <Route path="/m/chronicle/day/:date" element={<DayPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('陈述内容')).toBeInTheDocument();
    expect(screen.getByText('发生的事')).toBeInTheDocument();
    expect(screen.queryByText('事件')).toBeNull();
  });
  it('keeps all tellings in one table and toggles corrected statements without losing their references', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      response({
        view: 'occurrence',
        occurrence: { id: 12, title: '考试' },
        time: null,
        place: null,
        fulfills: null,
        people: [],
        parent: null,
        parts: [],
        tellings: [
          {
            said_at: '2026-08-13',
            statements: [{ ...statement, id: 5, content: '138分', fragment_id: 10, said_at: '2026-08-13' }],
          },
          { said_at: '2026-08-12', statements: [{ ...statement, id: 4, content: '128分', rank: 'deprecated' }] },
        ],
        links: [{ from_id: 5, to_id: 4, kind: 'corrects' }],
      }),
    );
    const { container } = render(
      <MemoryRouter initialEntries={['/m/chronicle/occurrence/12']}>
        <Routes>
          <Route path="/m/chronicle/occurrence/:id" element={<OccurrencePage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('138分');
    expect(container.querySelectorAll('.statement-table')).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: '包含的事' })).not.toBeInTheDocument();
    expect(container.querySelector('.timeline-table')).toBeNull();
    expect([...container.querySelectorAll('article')].map((el) => el.id)).toEqual(['statement-4', 'statement-5']);
    expect(screen.getByRole('link', { name: '更正 2026-08-12' })).toHaveAttribute(
      'href',
      '/m/chronicle/fragment/9#statement-4',
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '显示被更正的陈述' }));
    expect(screen.queryByText('128分')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '更正 2026-08-12' })).toBeInTheDocument();
  });
  it('renders the real search SQL projection, including stored excerpt and names', async () => {
    const { testDir } = setupChronicleTestDb('web-search-contract-');
    try {
      const db = getWritableDb();
      const subject = Number(
        db
          .prepare(
            "INSERT INTO entities(type,canonical_name,display_name,first_mentioned,last_updated) VALUES ('person','subject','陈述主体','2026-01-01','2026-01-01')",
          )
          .run().lastInsertRowid,
      );
      const holder = Number(
        db
          .prepare(
            "INSERT INTO entities(type,canonical_name,display_name,first_mentioned,last_updated) VALUES ('person','holder','说法持有人','2026-01-01','2026-01-01')",
          )
          .run().lastInsertRowid,
      );
      const fragment = Number(
        db
          .prepare(
            "INSERT INTO fragments(raw_text,conversation_date,created_at) VALUES ('原话说这次评估很好','2026-08-12','2026-08-12')",
          )
          .run().lastInsertRowid,
      );
      const { ids } = addStatements(
        [
          {
            fragment_id: fragment,
            subject_id: subject,
            holder_id: holder,
            kind: 'view',
            content: '评估很好',
            excerpt: '原话说这次评估很好',
            valid_from: '2026-08',
            valid_to: '2026-09',
          },
        ],
        null,
        'test',
      );
      const occurrence = addOccurrence(
        { title: '这次评估', date: '2026-08-12', statementIds: ids, reason: 'test contract' },
        'test',
      );
      const payload = search({ keyword: '评估' });
      expect(payload.sections.find((s) => s.heading === 'Statements')?.table.rows[0]).toMatchObject({
        subject: '陈述主体',
        holder: '说法持有人',
        excerpt: '原话说这次评估很好',
        valid_from: '2026-08',
        valid_to: '2026-09',
        occurrence_title: '这次评估',
      });
      globalThis.fetch = vi.fn().mockResolvedValue(response(payload));
      render(
        <MemoryRouter initialEntries={['/m/chronicle/search?q=评估']}>
          <StatementSearchPage />
        </MemoryRouter>,
      );
      await screen.findByText('评估很好');
      fireEvent.click(screen.getByRole('button', { name: '展开' }));
      expect(screen.getByRole('link', { name: '陈述主体' })).toHaveAttribute('href', `/m/chronicle/entity/${subject}`);
      expect(screen.getByRole('link', { name: '说法持有人' })).toHaveAttribute('href', `/m/chronicle/entity/${holder}`);
      expect(screen.getAllByRole('link', { name: '这次评估' })[0]).toHaveAttribute(
        'href',
        `/m/chronicle/occurrence/${occurrence.id}`,
      );
      expect(screen.getByText(/2026-08 至 2026-09/)).toBeInTheDocument();
      expect(
        within(screen.getByText('评估很好').closest('article')!).getByText('原话说这次评估很好'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: '片段' })).toHaveAttribute(
        'href',
        `/m/chronicle/fragment/${fragment}#statement-${ids[0]}`,
      );
    } finally {
      teardownChronicleTestDb(testDir);
    }
  });
  it('shows conflicts returned by the real profile view', async () => {
    const { testDir } = setupChronicleTestDb('web-profile-contract-');
    try {
      const db = getWritableDb();
      const f = Number(
        db
          .prepare(
            "INSERT INTO fragments(raw_text,conversation_date,created_at) VALUES ('出生于2000年，也说出生于2001年','2026-08-12','2026-08-12')",
          )
          .run().lastInsertRowid,
      );
      addStatements(
        [
          {
            fragment_id: f,
            subject_id: 1,
            holder_id: 1,
            kind: 'fact',
            attribute: 'birth_date',
            value: '2000',
            content: '出生于2000年',
            excerpt: '出生于2000年',
          },
          {
            fragment_id: f,
            subject_id: 1,
            holder_id: 1,
            kind: 'fact',
            attribute: 'birth_date',
            value: '2001',
            content: '出生于2001年',
            excerpt: '出生于2001年',
          },
        ],
        null,
        'test',
      );
      const payload = viewProfile({ entity_id: 1 });
      globalThis.fetch = vi.fn().mockResolvedValue(response(payload));
      render(
        <MemoryRouter initialEntries={['/m/chronicle/entity/1']}>
          <Routes>
            <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      expect(await screen.findAllByText('属性冲突')).toHaveLength(2);
      expect(screen.getAllByText('出生于2000年')).toHaveLength(2);
      expect(screen.getAllByText('出生于2001年')).toHaveLength(2);
    } finally {
      teardownChronicleTestDb(testDir);
    }
  });
  it("shows a parent on the child's page from the parent's statement", async () => {
    const { testDir } = setupChronicleTestDb('web-profile-incoming-');
    try {
      const db = getWritableDb();
      const person = (name: string) =>
        Number(
          db
            .prepare(
              "INSERT INTO entities(type,canonical_name,display_name,first_mentioned,last_updated) VALUES ('person',?,?,'2026-01-01','2026-01-01')",
            )
            .run(name, name).lastInsertRowid,
        );
      const father = person('示例子');
      const son = person('示例戊');
      const f = Number(
        db
          .prepare(
            "INSERT INTO fragments(raw_text,conversation_date,created_at) VALUES ('叔叔甲，即系示例戊嘅爸爸','2026-10-03','2026-10-03')",
          )
          .run().lastInsertRowid,
      );
      addStatements(
        [
          {
            fragment_id: f,
            subject_id: father,
            holder_id: 1,
            kind: 'fact',
            attribute: 'parent_of',
            object_id: son,
            content: '示例子是示例戊的父亲。',
            excerpt: '叔叔甲，即系示例戊嘅爸爸',
          },
        ],
        null,
        'test',
      );
      globalThis.fetch = vi.fn().mockResolvedValue(response(viewProfile({ entity_id: son })));
      render(
        <MemoryRouter initialEntries={[`/m/chronicle/entity/${son}`]}>
          <Routes>
            <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      expect(await screen.findAllByText('父母')).toHaveLength(2);
      expect(screen.getAllByRole('link', { name: '示例子' })[0]).toHaveAttribute(
        'href',
        `/m/chronicle/entity/${father}`,
      );
    } finally {
      teardownChronicleTestDb(testDir);
    }
  });

  it('lists a relation that has ended, time unknown, under relations as a past one', async () => {
    const { testDir } = setupChronicleTestDb('web-profile-ended-');
    try {
      const db = getWritableDb();
      const person = (name: string) =>
        Number(
          db
            .prepare(
              "INSERT INTO entities(type,canonical_name,display_name,first_mentioned,last_updated) VALUES ('person',?,?,'2026-01-01','2026-01-01')",
            )
            .run(name, name).lastInsertRowid,
        );
      const groom = person('林丙');
      const ex = person('林丙的前女友');
      const f = Number(
        db
          .prepare(
            "INSERT INTO fragments(raw_text,conversation_date,created_at) VALUES ('新郎同前一个女朋友分手之后','2026-10-03','2026-10-03')",
          )
          .run().lastInsertRowid,
      );
      addStatements(
        [
          {
            fragment_id: f,
            subject_id: ex,
            holder_id: 'unknown',
            kind: 'fact',
            attribute: 'partner_of',
            object_id: groom,
            ended: true,
            time_text: '已分手，时间未说',
            content: '她是林丙的前女友，两人已经分手。',
            excerpt: '新郎同前一个女朋友分手之后',
          },
        ],
        null,
        'test',
      );
      globalThis.fetch = vi.fn().mockResolvedValue(response(viewProfile({ entity_id: ex })));
      render(
        <MemoryRouter initialEntries={[`/m/chronicle/entity/${ex}`]}>
          <Routes>
            <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      const relations = (await screen.findByRole('heading', { name: '关系' })).closest('section')!;
      const row = within(relations).getByText('恋人').parentElement!;
      expect(within(row).getByText(/她是林丙的前女友/)).toBeInTheDocument();
      expect(within(row).getAllByText('已结束')).toHaveLength(1);
      void groom;
      expect(within(row).queryByText('已结束，时间未说')).toBeNull();
    } finally {
      teardownChronicleTestDb(testDir);
    }
  });
  it('passes occurrence as_of and retains timeline context and snapshot links', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      response({
        view: 'occurrence',
        occurrence: { id: 12, title: '历史中的事', date: '2026-08-12' },
        time: null,
        place: null,
        fulfills: null,
        people: [{ id: 2, name: '参与者' }],
        parent: { id: 13, title: '上级的事' },
        parts: [
          {
            id: 14,
            title: '下级的事',
            date: '2026-08-03',
            time: { from: '2026-08-03', to: '2026-08-04' },
            statements: 2,
            parts: 0,
            people: [{ id: 2, name: '参与者' }],
            place: { id: 7, name: '教室' },
          },
          {
            id: 16,
            title: '隔两天的事',
            date: '2026-08-07',
            time: { from: '2026-08-07', to: '2026-08-07' },
            statements: 1,
            parts: 2,
            people: [],
            place: null,
          },
          {
            id: 17,
            title: '七月某天的事',
            date: '2026-07',
            time: null,
            statements: 1,
            parts: 0,
            people: [{ id: 2, name: '参与者' }],
            place: null,
          },
          {
            id: 15,
            title: '日期未定的事',
            date: null,
            time: null,
            statements: 0,
            parts: 0,
            people: [],
            place: null,
          },
        ],
        tellings: [],
        links: [],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/occurrence/12?from=2026&to=2026-09&entity_id=2&as_of=2026-08-12']}>
        <Routes>
          <Route path="/m/chronicle/occurrence/:id" element={<OccurrencePage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('历史中的事');
    expect(fetch).toHaveBeenCalledWith('/api/chronicle/occurrences/12?as_of=2026-08-12', expect.anything());
    expect(screen.getByRole('link', { name: '时间线' })).toHaveAttribute(
      'href',
      '/m/chronicle/timeline?from=2026&to=2026-09&entity_id=2&as_of=2026-08-12',
    );
    expect(screen.getAllByRole('link', { name: '参与者' })[0]).toHaveAttribute(
      'href',
      '/m/chronicle/entity/2?as_of=2026-08-12',
    );
    const parts = screen.getByRole('heading', { name: '包含的事' }).closest('section')!;
    expect(within(parts).getByText('4 件事')).toBeInTheDocument();
    const gantt = parts.querySelector('[data-parts-gantt]') as HTMLElement;
    expect(['08-03', '08-04', '08-07'].map((day) => within(gantt).getByText(day))).toHaveLength(3);
    expect(within(gantt).getByText('隔 2 天')).toBeInTheDocument();
    expect(
      within(gantt)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual([
      '/m/chronicle/occurrence/14?from=2026&to=2026-09&entity_id=2&as_of=2026-08-12',
      '/m/chronicle/occurrence/16?from=2026&to=2026-09&entity_id=2&as_of=2026-08-12',
    ]);
    const bar = within(gantt).getByRole('link', { name: '下级的事' }).parentElement!;
    expect(bar).toHaveClass('bg-accent-soft');
    expect([...bar.querySelectorAll('span')].map((el) => el.textContent)).toEqual(['两天', '教室', '参与者']);
    expect(within(gantt).getByText('内含 2 件事')).toBeInTheDocument();
    expect(gantt.textContent).not.toContain('·');
    const list = parts.querySelector('[data-parts-list]') as HTMLElement;
    expect(
      within(list)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['下级的事', '隔两天的事']);
    expect(within(parts).getByRole('heading', { name: '7月里哪天不确定' })).toBeInTheDocument();
    expect(within(parts).getByRole('heading', { name: '没记下日期的 1 件' })).toBeInTheDocument();
    expect(within(parts).getByRole('link', { name: '日期未定的事' })).toHaveAttribute(
      'href',
      '/m/chronicle/occurrence/15?from=2026&to=2026-09&entity_id=2&as_of=2026-08-12',
    );
    for (const link of screen.getAllByRole('link'))
      expect(checkLink(link.getAttribute('href')!)).toEqual({ unresolved: false, undeclared: [] });
  });
  it('shows all old event destinations with live mapped IDs and explicit none reasons', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      response({
        view: 'legacy-event-resolution',
        targets: [
          {
            id: 1,
            target_type: 'occurrence',
            target_id: 88,
            resolved_target_id: 99,
            entity: { display_name: '已合并的事' },
            note: '合并后目标',
          },
          { id: 2, target_type: 'day', target_date: '2026-09-01', resolved_target_id: null, note: '按日阅读' },
          { id: 3, target_type: 'none', resolved_target_id: null, note: '仅有旧汇总，没有新去处' },
        ],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/event/975']}>
        <Routes>
          <Route path="/m/chronicle/event/:id" element={<LegacyEventPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('link', { name: '已合并的事' })).toHaveAttribute(
      'href',
      '/m/chronicle/occurrence/99',
    );
    expect(screen.getByRole('link', { name: '2026-09-01' })).toHaveAttribute('href', '/m/chronicle/day/2026-09-01');
    expect(screen.getByText('仅有旧汇总，没有新去处')).toBeInTheDocument();
  });
  it('paginates on the server and resets offset after a kind filter', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) =>
      response({
        view: 'statements',
        rows: [statement],
        total: 101,
        kind_counts: { all: 101, fact: 20, happened: 40, view: 41, plan: 0 },
        offset: Number(new URL(url, 'http://example.test').searchParams.get('offset') || 0),
        limit: 50,
      }),
    );
    render(
      <MemoryRouter>
        <StatementsPage />
      </MemoryRouter>,
    );
    await screen.findByText('陈述内容');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith('/api/chronicle/statements?limit=50&offset=50', expect.anything()),
    );
    expect(await screen.findByRole('tab', { name: /^看法\s*41$/ })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: /^全部\s*101$/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^打算\s*0$/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^发生的事\s*40$/ })).toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('limit=1&'))).toBe(false);
    fireEvent.click(screen.getByRole('tab', { name: /^看法/ }));
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith('/api/chronicle/statements?limit=50&kind=view', expect.anything()),
    );
  });
  it('hides the old entity immediately when navigating to another identity', async () => {
    let resolveSecond: (value: unknown) => void = () => {};
    const profile = {
      view: 'profile',
      entity: { id: 2, display_name: '第一位人物' },
      names: [],
      gender: null,
      attributes: [],
      facts: [],
      happened: [],
      views: [],
      plans: [],
      occurrences: [],
      kinship: null,
    };
    globalThis.fetch = vi.fn().mockImplementation((url: string) =>
      url.includes('/checks/entities/') || url.includes('/clarification-requests')
        ? Promise.resolve(response({ sections: [] }))
        : new URL(url, 'http://example.test').pathname.endsWith('/2')
          ? Promise.resolve(response(profile))
          : new Promise((resolve) => {
              resolveSecond = resolve;
            }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/entity/2']}>
        <Link to="/m/chronicle/entity/3">换人</Link>
        <Routes>
          <Route path="/m/chronicle/entity/:id" element={<EntityDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('第一位人物');
    fireEvent.click(screen.getByRole('link', { name: '换人' }));
    await waitFor(() => expect(screen.queryByText('第一位人物')).not.toBeInTheDocument());
    resolveSecond(response({ ...profile, entity: { id: 3, display_name: '第二位人物' } }));
    expect(await screen.findByText('第二位人物')).toBeInTheDocument();
  });
});
