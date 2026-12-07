import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { chronicleChecksHomeCopyResources } from '../../../../src/shared/i18n/chronicle-checks-home-copy';
import { chronicleChecksCopyResources } from '../../../../src/shared/i18n/chronicle-checks-copy';
import { translationResources } from '../../../../src/shared/i18n/resources';
import { webI18n } from '../../i18n';
import ChecksPage from './ChecksPage';

afterEach(async () => {
  vi.restoreAllMocks();
  await webI18n.changeLanguage('zh-CN');
});

const table = (rows: Array<Record<string, unknown>>) => ({ columns: [], rows });

const found = (id: number, state: string, group: string, rest: Record<string, unknown> = {}) => ({
  record_id: id,
  check_kind: 'suspect:screen',
  target_type: 'statement',
  target_id: String(1000 + id),
  verdict: 'fix',
  checked_at: '2026-10-31T06:00:00Z',
  case_id: id,
  case_state: state,
  board_group: group,
  step: 'content',
  first_model: 'claude',
  note: `模型理由 ${id}`,
  fragment_id: 900 + id,
  source_check: JSON.stringify({ date: '2026-09-05', excerpt: `原话 ${id}`, content: `陈述 ${id} 的内容` }),
  ...rest,
});

const FINDINGS = [
  found(1, 'fixed', 'fixed', {
    review_model: 'codex',
    review_verdict: 'agree',
    request_id: 71,
    request_status: 'resolved',
    fixed_at: '2026-11-21T06:20:00Z',
  }),
  found(2, 'asked', 'with_user', {
    verdict: 'ask',
    review_model: 'codex',
    review_verdict: 'agree',
    request_id: 77,
    request_status: 'open',
    last_asked_at: '2026-11-20T13:00:00Z',
    asked_count: 1,
  }),
  found(3, 'review', 'system'),
  found(4, 'cleared', 'upheld', { verdict: 'fine', review_model: 'codex', review_verdict: 'agree' }),
  found(5, 'failed', 'shelved', { verdict: 'ask', state_reason: 'model timed out' }),
  found(6, 'stale', 'stale'),
  found(7, 'open', 'system', { verdict: null, first_model: null }),
];
const GROUPS = ['fixed', 'with_user', 'system', 'upheld', 'shelved', 'stale', 'reverted'];

const WAITING = [
  {
    ...found(2, 'asked', 'with_user', { request_id: 77, request_status: 'open' }),
    question: '这句话是你说的吗？',
    context: '原话只写了“去报到”，没有说是谁去',
    request_created_at: '2026-11-18T00:00:00Z',
  },
];

const SUMMARY = {
  waiting: 1,
  waiting_oldest: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  system: 2,
  system_states: '{"review":2}',
  fixed_30d: 4,
  fixed_today: 1,
  fixed_limit: 10,
  autofix_paused: 0,
  statements_checked: 1284,
  statements_total: 23918,
  statements_holding: 1251,
  statements_per_day: 120,
  calls_today: 40,
  calls_limit: 200,
  sampled_30d: 30,
  sample_missed_30d: 1,
};

const PROGRESS = [
  {
    group: 'screen',
    covered: 1284,
    total: 23918,
    buckets: '{"cleared":1043,"fixed":21,"asked":3,"open":2,"review":1}',
    last_checked_at: '2026-10-31T06:00:00Z',
  },
  {
    group: 'entity',
    covered: 116,
    total: 116,
    buckets: '{"cleared":101,"asked":1}',
    last_checked_at: '2026-10-18T06:00:00Z',
  },
  { group: 'rule', covered: 136, total: 140, buckets: '{"cleared":131,"fixed":5,"open":4}', last_checked_at: null },
];

interface Options {
  boardError?: boolean;
  waiting?: Array<Record<string, unknown>>;
  findings?: Array<Record<string, unknown>>;
  lostPosts?: number;
  reply?: (
    path: string,
    body: Record<string, unknown>,
  ) => { status: number; body: Record<string, unknown> } | undefined;
}

function serve(options: Options = {}) {
  const all = options.findings ?? FINDINGS;
  const post = vi.fn();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const path = url.pathname;
    const respond = (payload: unknown) =>
      ({ ok: true, status: 200, json: async () => ({ ok: true, payload }) }) as Response;
    if (init?.method === 'POST') {
      post(path, JSON.parse(String(init.body)));
      if (post.mock.calls.length <= (options.lostPosts ?? 0)) throw new TypeError('network');
      const reply = options.reply?.(path, JSON.parse(String(init.body)));
      if (reply)
        return { ok: reply.status < 400, status: reply.status, json: async () => reply.body } as unknown as Response;
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
    }
    if (path === '/api/chronicle/checks/finding-board') {
      if (options.boardError)
        return { ok: true, status: 200, json: async () => ({ ok: false, error: 'read failed' }) } as Response;
      const state = url.searchParams.get('state') ?? 'all';
      const limit = Number(url.searchParams.get('limit') ?? 20);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const rows = state === 'all' ? all : all.filter((f) => f.board_group === state);
      return respond({
        sections: [
          { heading: 'Findings', table: table(rows.slice(offset, offset + limit)) },
          {
            heading: 'Findings page',
            table: table([
              {
                days: 30,
                state,
                limit,
                offset,
                total: rows.length,
                has_more: Number(offset + limit < rows.length),
                previous_record_id: rows[offset - 1]?.record_id ?? null,
              },
            ]),
          },
          {
            heading: 'Counts',
            table: table([
              { state: 'all', n: all.length },
              ...GROUPS.map((g) => ({ state: g, n: all.filter((f) => f.board_group === g).length })),
            ]),
          },
          { heading: 'Waiting', table: table(options.waiting ?? WAITING) },
        ],
      });
    }
    if (path === '/api/chronicle/checks/home')
      return respond({
        sections: [
          { heading: 'Summary', table: table([SUMMARY]) },
          { heading: 'Progress', table: table(PROGRESS) },
        ],
      });
    if (path === '/api/chronicle/profiles/3')
      return respond({ view: 'profile', entity: { id: 3, display_name: '示例大学', type: 'organization' } });
    return { ok: true, status: 200, json: async () => ({ ok: false, error: 'not found' }) } as Response;
  }) as unknown as typeof fetch;
  return { post };
}

function renderHome(path = '/m/chronicle/system-checks') {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/m/chronicle/system-checks" element={<ChecksPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const section = (name: string) => document.querySelector<HTMLElement>(`[data-checks-${name}]`)!;
const row = (id: number) => section('findings').querySelector(`[data-finding-row="${id}"]`) as HTMLElement;
const boardCalls = () =>
  vi
    .mocked(globalThis.fetch)
    .mock.calls.map(([u]) => String(u))
    .filter((u) => u.startsWith('/api/chronicle/checks/finding-board'));

describe('system checks home: totals and waiting questions', () => {
  it('shows the four totals and whether automatic correction is on', async () => {
    serve();
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    const summary = section('summary');
    expect(within(summary).getByText('等你回答')).toBeInTheDocument();
    expect(within(summary).getByText('最早 3 天前')).toBeInTheDocument();
    expect(within(summary).getByText('等另一个模型')).toBeInTheDocument();
    expect(within(summary).getByText('今天 1 / 上限 10')).toBeInTheDocument();
    expect(within(summary).getByText('其中 1,251 条成立，每天约查 120 条')).toBeInTheDocument();
    expect(within(summary).getByText('核查运行中，自动修正已开启')).toBeInTheDocument();
  });

  it('lists each question a check raised and leads to its answer', async () => {
    serve();
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '等你回答' });
    const waiting = section('waiting');
    const q = waiting.querySelector('[data-waiting-row="77"]') as HTMLElement;
    expect(within(q).getByText('这句话是你说的吗？')).toBeInTheDocument();
    expect(within(q).getByText('原话只写了“去报到”，没有说是谁去')).toBeInTheDocument();
    expect(within(q).getByRole('link', { name: '看依据' })).toHaveAttribute('href', '/m/chronicle/clarifications/77');
    expect(within(q).queryByRole('button', { name: '回答' })).not.toBeInTheDocument();
    expect(within(q).getByRole('link', { name: '回答' })).toHaveAttribute('href', '/m/chronicle/clarifications/77');
  });

  it('leaves the block out when nothing waits', async () => {
    serve({ waiting: [] });
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    expect(document.querySelector('[data-checks-waiting]')).toBeNull();
  });
});

describe('system checks home: findings', () => {
  it('filters by the seven handling statuses, showing undone and stale tabs only when they have findings', async () => {
    serve();
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    expect(screen.getByText('近 30 天 7 条')).toBeInTheDocument();
    const tabs = within(section('findings').querySelector('[role="tablist"]') as HTMLElement).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      '全部 7',
      '等你回答 1',
      '系统处理中 2',
      '已自动修正 1',
      '查证后成立 1',
      '已搁置 1',
      '已失效 1',
    ]);
    const rows = () => [...section('findings').querySelectorAll('[data-finding-row]')];
    expect(rows()).toHaveLength(5);
    await userEvent.click(screen.getByRole('button', { name: '显示其余 2 条' }));
    await waitFor(() => expect(rows()).toHaveLength(7));
    expect(rows().map((r) => r.getAttribute('data-handling-state'))).toEqual([
      'fixed',
      'with_user',
      'system',
      'upheld',
      'shelved',
      'stale',
      'system',
    ]);
    await userEvent.click(screen.getByRole('tab', { name: '系统处理中 2' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(boardCalls().some((u) => u.includes('state=system'))).toBe(true);
  });

  it('writes each row as the question and the conclusion as it stands, with both models and what comes next', async () => {
    serve();
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    await userEvent.click(screen.getByRole('button', { name: '显示其余 2 条' }));
    await waitFor(() => expect(row(7)).not.toBeNull());
    expect(within(row(1)).getByText('原文是这么说的吗？')).toBeInTheDocument();
    expect(within(row(1)).getByText('与原文不符：模型理由 1')).toBeInTheDocument();
    expect(within(row(1)).getByRole('link', { name: '陈述 1 的内容' })).toHaveAttribute(
      'href',
      '/m/chronicle/fragment/901#statement-1001',
    );
    expect(within(row(1)).getByText('片段初筛；本段“原话 1”；Claude 判应改正，Codex 判同意')).toBeInTheDocument();
    expect(within(row(1)).getAllByRole('button', { name: '撤销' }).length).toBeGreaterThan(0);
    expect(within(row(2)).getAllByText(/已问你/).length).toBeGreaterThan(0);
    expect(within(row(2)).getAllByRole('link', { name: '回答' })[0]).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications/77',
    );
    expect(within(row(4)).getByText('成立')).toBeInTheDocument();
    expect(within(row(4)).queryByText(/与原文不符/)).not.toBeInTheDocument();
    expect(within(row(4)).getByText(/Claude 判无误，Codex 判同意/)).toBeInTheDocument();
    expect(within(row(3)).getByText(/还没有复核/)).toBeInTheDocument();
    expect(within(row(3)).getAllByText('等另一个模型').length).toBeGreaterThan(0);
    expect(within(row(5)).getAllByText('多次处理失败，已搁置').length).toBeGreaterThan(0);
    expect(within(row(7)).getAllByText('等系统处理').length).toBeGreaterThan(0);
    expect(within(row(7)).queryByText('已自动修正')).not.toBeInTheDocument();
  });

  it('updates an earlier finding after undo without collapsing the expanded list', async () => {
    const findings = [...FINDINGS];
    const { post } = serve({
      findings,
      reply: () => {
        findings[0] = found(1, 'fixed', 'reverted', { request_id: 71, reverted_at: '2026-11-22T06:00:00Z' });
        return undefined;
      },
    });
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    await userEvent.click(screen.getByRole('button', { name: '显示其余 2 条' }));
    await waitFor(() => expect(row(7)).toBeInTheDocument());
    await userEvent.click(within(row(1)).getAllByRole('button', { name: '撤销' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: '撤销自动修正' });
    await userEvent.type(within(dialog).getByRole('textbox'), '原来的说法是对的');
    const before = boardCalls().length;
    await userEvent.click(within(dialog).getByRole('button', { name: '撤销' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/chronicle/check-actions/issues/71/undo-answer', {
        opId: expect.any(String),
      }),
    );
    await waitFor(() => expect(boardCalls().length).toBeGreaterThan(before));
    await waitFor(() => expect(row(1)).toHaveAttribute('data-handling-state', 'reverted'));
    expect(row(7)).toBeInTheDocument();
  });

  it('narrows the findings to one entity from ?entity_id= and clears the filter', async () => {
    serve();
    renderHome('/m/chronicle/system-checks?entity_id=3');
    expect(await screen.findByText('只看与 示例大学 有关的核查发现')).toBeInTheDocument();
    expect(boardCalls().some((u) => u.includes('entity_id=3'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    await waitFor(() => expect(boardCalls().some((u) => !u.includes('entity_id'))).toBe(true));
  });

  it('shows the failure of a read with a way to retry', async () => {
    serve({ boardError: true });
    renderHome();
    expect(await screen.findByText('核查未能加载')).toBeInTheDocument();
    const before = boardCalls().length;
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(boardCalls().length).toBeGreaterThan(before));
  });
});

describe('system checks home: progress', () => {
  it('shows how far each kind of check has got and what its suspicions came to', async () => {
    serve();
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '查到哪了' });
    const progress = section('progress');
    const screen_ = progress.querySelector('[data-progress-row="screen"]') as HTMLElement;
    expect(within(screen_).getByText('片段初筛')).toBeInTheDocument();
    expect(within(screen_).getByText('1,284 / 23,918')).toBeInTheDocument();
    expect(within(screen_).getByText('无误 1,043，已自动修正 21，问你 3，处理中 3')).toBeInTheDocument();
    const rule = progress.querySelector('[data-progress-row="rule"]') as HTMLElement;
    expect(within(rule).getByText('规则扫描')).toBeInTheDocument();
    expect(within(rule).getByText('无误 131，已自动修正 5，问你 0，处理中 4')).toBeInTheDocument();
    expect(progress.querySelector('[data-progress-row="entity"]')).not.toBeNull();
  });
});

describe('system checks home in four languages', () => {
  it('keeps the selected filter across a language change without reading again', async () => {
    serve();
    const engine = i18next.createInstance();
    const resources = Object.fromEntries(
      ['zh-CN', 'en', 'zh-HK', 'ja'].map((locale) => [
        locale,
        {
          translation: {
            ...(locale === 'en' ? translationResources.en.translation : translationResources['zh-CN'].translation),
            ...chronicleChecksCopyResources[locale as keyof typeof chronicleChecksCopyResources].translation,
            ...chronicleChecksHomeCopyResources[locale as keyof typeof chronicleChecksHomeCopyResources].translation,
          },
        },
      ]),
    );
    await engine.init({ resources, lng: 'zh-CN', fallbackLng: false, interpolation: { escapeValue: false } });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <ChecksPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    await userEvent.click(screen.getByRole('tab', { name: '已自动修正 1' }));
    await waitFor(() => expect(section('findings').querySelectorAll('[data-finding-row]')).toHaveLength(1));
    const calls = vi.mocked(fetch).mock.calls.length;
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = chronicleChecksHomeCopyResources[locale].translation.checksHome;
      expect(screen.getByRole('heading', { level: 2, name: copy.findings.title })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: new RegExp(copy.tab.fixed) })).toHaveAttribute('aria-selected', 'true');
      expect(fetch).toHaveBeenCalledTimes(calls);
    }
  });
});

describe('system checks home: waiting questions and paging', () => {
  it('sends a waiting question the Host gave no in-place answers to its page to answer', async () => {
    serve();
    renderHome();
    const q = (await screen.findByText('这句话是你说的吗？')).closest('[data-waiting-row]') as HTMLElement;
    expect(within(q).queryByRole('button', { name: '是' })).toBeNull();
    expect(within(q).getByRole('link', { name: '回答' })).toHaveAttribute('href', '/m/chronicle/clarifications/77');
  });

  it('keeps the next finding visible when an earlier finding leaves the selected tab', async () => {
    const findings = Array.from({ length: 10 }, (_, index) => found(index + 1, 'cleared', 'upheld'));
    serve({ findings });
    renderHome();
    await userEvent.click(await screen.findByRole('tab', { name: '查证后成立 10' }));
    const more = await screen.findByRole('button', { name: '显示其余 5 条' });
    findings.splice(1, 1);
    await userEvent.click(more);
    await waitFor(() => expect(row(6)).toBeInTheDocument());
    expect(row(2)).not.toBeInTheDocument();
    expect(row(10)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /显示其余/ })).not.toBeInTheDocument();
  });

  it('updates the counts and the rest of the list when findings change between pages', async () => {
    const findings = Array.from({ length: 6 }, (_, index) => found(index + 1, 'cleared', 'upheld'));
    serve({ findings });
    renderHome();
    const more = await screen.findByRole('button', { name: '显示其余 1 条' });

    findings.push(...Array.from({ length: 94 }, (_, index) => found(index + 7, 'cleared', 'upheld')));
    await userEvent.click(more);
    const next = await screen.findByRole('button', { name: '显示其余 45 条' });
    expect(screen.getByRole('tab', { name: '查证后成立 100' })).toBeInTheDocument();
    expect(row(55)).toBeInTheDocument();

    findings.splice(55);
    await userEvent.click(next);
    await screen.findByRole('tab', { name: '查证后成立 55' });
    expect(screen.queryByRole('button', { name: /显示其余/ })).not.toBeInTheDocument();
    expect(boardCalls().map((path) => new URL(path, 'http://localhost').searchParams.get('offset'))).toEqual([
      '0',
      '5',
      '55',
    ]);
  });

  it('reads the next page from where the list ends instead of growing the first page', async () => {
    serve();
    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    await userEvent.click(screen.getByRole('button', { name: '显示其余 2 条' }));
    await waitFor(() => expect(boardCalls().some((u) => u.includes('offset=5') && u.includes('limit=50'))).toBe(true));
    expect(boardCalls().filter((url) => url.includes('offset=0'))).toHaveLength(1);
  });
});

const PAIR = {
  ...found(8, 'asked', 'with_user', { request_id: 88, request_status: 'open' }),
  question: '示例甲和示例乙是同一个人吗？',
  inline_answer: JSON.stringify({
    source: 'template',
    revision: 'a'.repeat(64),
    yes: 'merge',
    no: 'notsame',
    unsure: 'unsure',
  }),
};
const LINES = [{ kind: 'merge', text: '示例乙', to: '示例甲', step: 0 }];

function answering(
  choose: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: { ok: true, id: 88, answerId: 5, state: 'preview', lines: LINES },
  },
) {
  return serve({
    waiting: [PAIR, ...WAITING],
    reply: (path) =>
      path.endsWith('/choose')
        ? choose
        : path.endsWith('/apply-draft')
          ? { status: 200, body: { ok: true, id: 88, answerId: 5, state: 'applied' } }
          : path.endsWith('/undo-answer')
            ? { status: 200, body: { ok: true, id: 88, answerId: 5, state: 'undone' } }
            : undefined,
  });
}
const pairRow = async () =>
  (await screen.findByText('示例甲和示例乙是同一个人吗？')).closest('[data-waiting-row]') as HTMLElement;

describe('system checks home: answering in place', () => {
  it('offers yes, no and not sure only on the rows the Host mapped', async () => {
    answering();
    renderHome();
    const q = await pairRow();
    for (const name of ['是', '不是', '我也不清楚'])
      expect(within(q).getByRole('button', { name })).toBeInTheDocument();
    const plain = section('waiting').querySelector('[data-waiting-row="77"]') as HTMLElement;
    expect(within(plain).queryByRole('button', { name: '是' })).toBeNull();
    expect(within(plain).getByRole('link', { name: '回答' })).toHaveAttribute('href', '/m/chronicle/clarifications/77');
  });

  it('yes shows the changes under the row, writes them once confirmed and can be undone', async () => {
    const { post } = answering();
    renderHome();
    const q = await pairRow();
    await userEvent.click(within(q).getByRole('button', { name: '是' }));
    expect(post).toHaveBeenCalledWith('/api/chronicle/check-actions/issues/88/choose', {
      revision: 'a'.repeat(64),
      choice: { kind: 'option', source: 'template', option: 'merge' },
      opId: expect.any(String),
    });
    const preview = await within(q).findByText('系统会这样改');
    expect(preview.closest('[data-change-list]')).not.toBeNull();
    expect(post.mock.calls.some(([p]) => String(p).endsWith('/apply-draft'))).toBe(false);
    await userEvent.click(within(q).getByRole('button', { name: '确认修改' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/chronicle/check-actions/issues/88/apply-draft', {
        answerId: 5,
        opId: expect.any(String),
      }),
    );
    expect(await within(q).findByText('已处理')).toBeInTheDocument();
    const before = boardCalls().length;
    await userEvent.click(within(q).getByRole('button', { name: '撤销这次修改' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/chronicle/check-actions/issues/88/undo-answer', {
        opId: expect.any(String),
      }),
    );
    await waitFor(() => expect(boardCalls().length).toBeGreaterThan(before));
    expect(await within(await pairRow()).findByRole('button', { name: '是' })).toBeInTheDocument();
  });

  it('cancelling the changes drops the draft, writes nothing and brings the buttons back', async () => {
    const { post } = answering();
    renderHome();
    const q = await pairRow();
    await userEvent.click(within(q).getByRole('button', { name: '不是' }));
    await within(q).findByText('系统会这样改');
    await userEvent.click(within(q).getByRole('button', { name: '取消' }));
    expect(within(q).queryByText('系统会这样改')).toBeNull();
    expect(within(q).getByRole('button', { name: '不是' })).toBeInTheDocument();
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/chronicle/check-actions/issues/88/undo-answer', {
        answerId: 5,
        opId: expect.any(String),
      }),
    );
    expect(post.mock.calls.some(([p]) => String(p).endsWith('/apply-draft'))).toBe(false);
  });

  it('not sure is submitted at once, like on the request page, and the row turns handled and can be undone', async () => {
    const { post } = answering();
    renderHome();
    await userEvent.click(await screen.findByRole('button', { name: '显示其余 2 条' }));
    await waitFor(() => expect(row(7)).toBeInTheDocument());
    const firstPageReads = () => boardCalls().filter((url) => url.includes('offset=0')).length;
    const beforeAnswer = firstPageReads();
    const q = await pairRow();
    await userEvent.click(within(q).getByRole('button', { name: '我也不清楚' }));
    expect(await within(q).findByText('已处理')).toBeInTheDocument();
    expect(post.mock.calls.map(([p]) => String(p))).toEqual([
      '/api/chronicle/check-actions/issues/88/choose',
      '/api/chronicle/check-actions/issues/88/apply-draft',
    ]);
    await waitFor(() => expect(firstPageReads()).toBeGreaterThan(beforeAnswer));
    expect(row(7)).toBeInTheDocument();
    await userEvent.click(within(q).getByRole('button', { name: '撤销这次修改' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith('/api/chronicle/check-actions/issues/88/undo-answer', {
        opId: expect.any(String),
      }),
    );
  });

  it('a merge the profiles cannot take says why', async () => {
    answering({
      status: 409,
      body: { ok: false, error: 'CHECK_MERGE_TYPE: step 0 (merge): profiles 1 and 2 are not the same kind' },
    });
    renderHome();
    const q = await pairRow();
    await userEvent.click(within(q).getByRole('button', { name: '是' }));
    expect(await within(q).findByRole('alert')).toHaveTextContent('两份档案类型不同');
  });

  it('shows the question of the view the buttons answer, when the view asks it in its own words', async () => {
    serve({
      waiting: [
        {
          ...PAIR,
          inline_answer: JSON.stringify({
            ...JSON.parse(PAIR.inline_answer),
            source: 'generated',
            question: '示例乙就是示例甲吗？',
          }),
        },
        ...WAITING,
      ],
    });
    renderHome();
    expect(await screen.findByText('示例乙就是示例甲吗？')).toBeInTheDocument();
    expect(screen.queryByText('示例甲和示例乙是同一个人吗？')).toBeNull();
  });

  it('a refused dry run says why and leaves only the way into the request page', async () => {
    const { post } = answering({ status: 409, body: { ok: false, error: 'CHECK_VIEW_STALE' } });
    renderHome();
    const q = await pairRow();
    await userEvent.click(within(q).getByRole('button', { name: '是' }));
    expect(await within(q).findByRole('alert')).toHaveTextContent('这页的内容已经变了');
    expect(within(q).queryByRole('button', { name: '是' })).toBeNull();
    expect(within(q).getByRole('link', { name: '点进去回答' })).toHaveAttribute(
      'href',
      '/m/chronicle/clarifications/88',
    );
    expect(post.mock.calls.some(([p]) => String(p).endsWith('/apply-draft'))).toBe(false);
  });
});

describe('system checks home: progressive rendering', () => {
  it('renders findings board before checks/home finishes loading', async () => {
    let releaseHome!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseHome = resolve;
    });
    serve();
    const orig = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/chronicle/checks/home') {
        await gate;
        return orig(input, init);
      }
      return orig(input, init);
    }) as unknown as typeof fetch;

    renderHome();
    await screen.findByRole('heading', { level: 2, name: '核查发现' });
    expect(section('findings')).toBeTruthy();
    expect(document.querySelector('[data-checks-summary]')).toBeNull();

    releaseHome();
    await waitFor(() => expect(document.querySelector('[data-checks-summary]')).not.toBeNull());
  });
});
