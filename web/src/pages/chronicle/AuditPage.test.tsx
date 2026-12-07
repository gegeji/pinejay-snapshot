import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import type {
  ChronicleClarificationList,
  ChronicleClarificationListRow,
} from '../../../../src/shared/contracts/shared/chronicle-wire';
import AuditPage from './AuditPage';
import { webI18n } from '../../i18n';

afterEach(async () => {
  await act(() => webI18n.changeLanguage('zh-CN'));
  vi.restoreAllMocks();
});

function row(id: number, fields: Partial<ChronicleClarificationListRow> = {}): ChronicleClarificationListRow {
  return {
    id,
    requestType: 'person_name',
    status: 'open',
    category: 'group',
    title: { kind: 'text', text: `示例群体${id}` },
    lean: null,
    createdAt: '2026-11-06T04:00:00Z',
    askedCount: 0,
    ...fields,
  };
}

const COUNTS = { decide: 49, checking: 0, handled: 1462 };

const DECIDE: ChronicleClarificationList = {
  view: 'clarification-list',
  segment: 'decide',
  now: '2026-11-29T00:00:00Z',
  counts: COUNTS,
  groups: [
    {
      category: 'group',
      total: 5,
      offset: 0,
      rows: [row(1, { lean: { kind: 'answered', text: '感觉不属于' } }), row(2), row(3)],
    },
    {
      category: 'unsupported',
      total: 1,
      offset: 0,
      rows: [
        row(4, {
          requestType: 'correction_target',
          status: 'asked',
          category: 'unsupported',
          title: { kind: 'text', text: '示例甲要搬去北京。' },
          lean: { kind: 'models-disagree', first: 'unsupported', review: 'clean' },
          askedCount: 3,
        }),
      ],
    },
    {
      category: 'same_person',
      total: 1,
      offset: 0,
      rows: [
        row(5, {
          requestType: 'entity_merge',
          category: 'same_person',
          title: { kind: 'pair', names: ['示例乙', '示例乙乙'] },
          lean: { kind: 'models-agree', verdict: 'unsupported' },
        }),
      ],
    },
  ],
};

const REST: ChronicleClarificationList = {
  ...DECIDE,
  groups: [{ category: 'group', total: 5, offset: 3, rows: [row(6), row(7)] }],
};

function respond(payload: unknown): Promise<Response> {
  return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, payload }) } as Response);
}

function mockList(handled: ChronicleClarificationList = { ...DECIDE, segment: 'handled', groups: [] }) {
  globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('category=group')) return respond(REST);
    if (url.includes('segment=handled')) return respond(handled);
    return respond(DECIDE);
  }) as unknown as typeof fetch;
}

function renderPage(path = '/m/chronicle/clarifications') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuditPage />
    </MemoryRouter>,
  );
}

const WITH_OTHER: ChronicleClarificationList = {
  ...DECIDE,
  groups: [
    { category: 'other', label: '时间先后', total: 1, offset: 0, rows: [row(8, { category: 'other' })] },
    {
      category: 'other',
      total: 3,
      offset: 0,
      rows: [row(9, { category: 'other', customLabel: '称呼对不上' })],
      customLabels: [{ label: '称呼对不上', total: 3 }],
    },
  ],
};

describe('AuditPage search and custom categories', () => {
  it('searches on the Host as you type, keeps the groups, and says when nothing matches', async () => {
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('q=%E8%80%81%E5%B8%88')) return respond({ ...DECIDE, q: '老师', groups: [DECIDE.groups[1]!] });
      if (url.includes('q=')) return respond({ ...DECIDE, groups: [] });
      return respond(DECIDE);
    }) as unknown as typeof fetch;
    renderPage();
    const box = await screen.findByRole('searchbox', { name: '搜索请求或人名' });
    await userEvent.type(box, '老师');
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/api/chronicle/clarification-list?segment=decide&limit=3&q=%E8%80%81%E5%B8%88',
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(
        [...document.querySelectorAll('[data-clarification-group]')].map((g) =>
          g.getAttribute('data-clarification-group'),
        ),
      ).toEqual(['unsupported']),
    );
    await userEvent.type(box, '没有');
    expect(await screen.findByText('没有和「老师没有」相关的请求。')).toBeInTheDocument();
  });

  it('shows a promoted category as its own group and offers to settle a shared custom one', async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posted.push({ url, body: JSON.parse(String(init.body)) });
        return respond({});
      }
      return respond(WITH_OTHER);
    }) as unknown as typeof fetch;
    renderPage();
    expect(await screen.findByRole('heading', { name: /^时间先后\s*1$/ })).toBeInTheDocument();
    const hint = document.querySelector<HTMLElement>('[data-custom-category="称呼对不上"]')!;
    expect(within(hint).getByText('有 3 条系统都叫「称呼对不上」，要加成一类吗？')).toBeInTheDocument();
    expect(screen.getByText('系统起的类别：称呼对不上')).toBeInTheDocument();
    await userEvent.click(within(hint).getByRole('button', { name: '加成一类' }));
    await waitFor(() =>
      expect(posted).toEqual([
        {
          url: '/api/chronicle/check-actions/categories',
          body: { label: '称呼对不上', action: 'promote', opId: expect.any(String) },
        },
      ]),
    );
    await userEvent.click(within(hint).getByRole('button', { name: '并到别的类' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: '这人是谁' }));
    await waitFor(() =>
      expect(posted.at(-1)!.body).toEqual({
        label: '称呼对不上',
        action: 'merge',
        category: 'who',
        opId: expect.any(String),
      }),
    );
  });
});

describe('AuditPage clarification list', () => {
  it('shows the three segments with counts and the groups the Host sent, titled by the record checked', async () => {
    mockList();
    renderPage();

    expect(screen.getByRole('heading', { level: 1, name: '核对请求' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '系统核查' })).toHaveAttribute('href', '/m/chronicle/system-checks');
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: '要你决定 49' })).toHaveAttribute('aria-selected', 'true'),
    );
    expect(screen.getByRole('tab', { name: '系统在查 0' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '已处理 1,462' })).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/chronicle/clarification-list?segment=decide&limit=3',
      expect.anything(),
    );

    const groups = [...document.querySelectorAll('[data-clarification-group]')].map((g) =>
      g.getAttribute('data-clarification-group'),
    );
    expect(groups).toEqual(['group', 'unsupported', 'same_person']);
    expect(screen.getByRole('heading', { name: /^群体里有谁\s*5$/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /^陈述和原文对不上\s*1$/ })).toBeInTheDocument();

    const first = document.querySelector<HTMLElement>('[data-clarification-row="1"]')!;
    expect(first).toHaveAttribute('href', '/m/chronicle/clarifications/1');
    expect(within(first).getByText('示例群体1')).toBeInTheDocument();
    expect(within(first).getByText('你写过「感觉不属于」')).toBeInTheDocument();
    expect(within(first).getByText('11 月 6 日提出')).toBeInTheDocument();

    const statement = document.querySelector<HTMLElement>('[data-clarification-row="4"]')!;
    expect(within(statement).getByText('示例甲要搬去北京。')).toBeInTheDocument();
    expect(within(statement).getByText('两个模型意见不一：一个判为原文不支持，一个判为通过')).toBeInTheDocument();
    expect(within(statement).getByText('11 月 6 日提出，问过 3 次')).toBeInTheDocument();

    const pair = document.querySelector<HTMLElement>('[data-clarification-row="5"]')!;
    expect(within(pair).getByText('示例乙和示例乙乙')).toBeInTheDocument();
    expect(within(pair).getByText('两个模型都判为原文不支持')).toBeInTheDocument();

    const plain = document.querySelector<HTMLElement>('[data-clarification-row="2"]')!;
    expect(plain.textContent).toBe('示例群体211 月 6 日提出');
  });

  it('reads the rest of a group from the Host when asked', async () => {
    mockList();
    renderPage();
    const group = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-clarification-group="group"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(group).getByText('显示其余 2 条')).toBeInTheDocument();
    expect(within(group).getByText('显示其余 3 条')).toBeInTheDocument();
    await userEvent.click(within(group).getByText('显示其余 2 条'));
    await waitFor(() => expect(group.querySelector('[data-clarification-row="7"]')).not.toBeNull());
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/chronicle/clarification-list?segment=decide&category=group&limit=100&offset=3',
      expect.anything(),
    );
    expect(within(group).queryByText(/显示其余/)).toBeNull();
  });

  it('folds the groups after the first two into one line each on a narrow screen until tapped', async () => {
    mockList();
    renderPage();
    const third = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-clarification-group="same_person"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const fold = within(third).getByRole('button', { name: /是不是同一个人/ });
    expect(fold).toHaveClass('md:hidden');
    expect(fold.nextElementSibling).toHaveClass('max-md:hidden');
    expect(document.querySelector('[data-clarification-group="group"] > button')).toBeNull();
    await userEvent.click(fold);
    expect(within(third).queryByRole('button', { name: /是不是同一个人/ })).toBeNull();
    expect(third.querySelector('[data-clarification-row="5"]')).toBeVisible();
  });

  it('switches segment in the URL and lands old status links on the matching segment', async () => {
    mockList();
    renderPage('/m/chronicle/clarifications?status=resolved');
    await waitFor(() => expect(screen.getByRole('tab', { name: /已处理/ })).toHaveAttribute('aria-selected', 'true'));
    expect(await screen.findByText('这一段没有核对请求。')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /要你决定/ }));
    await waitFor(() => expect(document.querySelector('[data-clarification-row="1"]')).not.toBeNull());
  });

  it('keeps only requests naming the record in the link and offers to show all of them', async () => {
    mockList();
    renderPage('/m/chronicle/clarifications?entity_id=12');
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(
        '/api/chronicle/clarification-list?segment=decide&entity_id=12&limit=3',
        expect.anything(),
      ),
    );
    expect(screen.getByText('只显示与人物 #12 相关的请求')).toBeInTheDocument();
    await userEvent.click(screen.getByText('显示全部请求'));
    await waitFor(() => expect(screen.queryByText('只显示与人物 #12 相关的请求')).toBeNull());
  });

  it('writes the English list with its own pair and count wording', async () => {
    await act(() => webI18n.changeLanguage('en'));
    mockList();
    renderPage();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'For you to decide 49' })).toBeInTheDocument());
    expect(screen.getByText('示例乙 and 示例乙乙')).toBeInTheDocument();
    expect(screen.getByText('Raised 11/6, asked 3 times')).toBeInTheDocument();
  });
});
