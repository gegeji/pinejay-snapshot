import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import FragmentDetailPage from './FragmentDetailPage';
import type { FragmentView } from './statementRead';
import { formatDateTime } from './fragmentLabels';
import { webI18n } from '../../i18n';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const fixture: FragmentView = {
  view: 'fragment',
  fragment: {
    id: 9,
    raw_text: '你😀今天考试',
    said_at: '2026-08-12',
    created_at: '2026-09-29T10:12:00Z',
    source_message_ids: '["m9"]',
    is_self: 1,
    is_hearsay: 0,
    is_archival: 0,
    is_ai_generated: 0,
    statement_status: 'extracted',
    statement_note: null,
  },
  source: { documents: [{ id: 1, title: '文档出处', url: null }] },
  statements: [
    {
      id: 4,
      fragment_id: 9,
      subject_id: 2,
      kind: 'view',
      content: '老师认为七成把握',
      said_at: '2026-08-12',
      rank: 'deprecated',
      span: { start: 1, end: 3 },
      retracted_at: '2026-09-01T08:30:00Z',
      retracted_reason: '原文说的是自己',
      created_at: '2026-08-12T12:01:40Z',
      created_by: '编纂官',
    },
    {
      id: 5,
      fragment_id: 9,
      subject_id: 1,
      kind: 'happened',
      content: '用户今天考试',
      said_at: '2026-08-12',
      rank: 'normal',
      span: { start: 3, end: 7 },
      created_at: '2026-08-12T12:01:55Z',
      created_by: '编纂官',
    },
  ],
  references: [],
};
function mount(payload: FragmentView = fixture) {
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, payload }) });
  render(
    <MemoryRouter initialEntries={['/m/chronicle/fragment/9#statement-4']}>
      <Routes>
        <Route path="/m/chronicle/fragment/:id" element={<FragmentDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}
describe('statement fragment', () => {
  it('lists the versions of a draft, with the open one marked and the others a link', async () => {
    await webI18n.changeLanguage('zh-CN');
    mount({
      ...fixture,
      draft: {
        version: 1,
        latest_version: 2,
        versions: [
          { version: 2, fragment_id: 12, committed_at: '2026-10-05T01:12:00Z' },
          { version: 1, fragment_id: 9, committed_at: '2026-10-03T12:16:00Z' },
        ],
      },
    });
    expect(await screen.findByText('第 1 版，共 2 版')).toBeTruthy();
    expect(screen.getByText('正在查看')).toBeTruthy();
    expect(screen.getByRole('link', { name: '查看' }).getAttribute('href')).toBe('/m/chronicle/fragment/12');
  });

  it('says nothing about versions when there is only one', async () => {
    await webI18n.changeLanguage('zh-CN');
    mount({ ...fixture, draft: null });
    await screen.findByRole('button', { name: '用户今天考试' });
    expect(screen.queryByText(/共 \d+ 版/)).toBeNull();
    expect(screen.queryByText('版本')).toBeNull();
  });

  it('reads the new view and preserves dates and full source without inventing source URLs', async () => {
    mount();
    await screen.findAllByText('老师认为七成把握');
    expect(fetch).toHaveBeenCalledWith('/api/chronicle/statement-fragments/9', expect.anything());
    expect(screen.getByRole('heading', { name: '2026-08-12 对话片段' })).toBeInTheDocument();
  });
  it('keeps withdrawn history and uses hash-selected UTF-16 highlights', async () => {
    mount();
    await screen.findByText('已撤回');
    await waitFor(() => expect(document.querySelector('mark')?.textContent).toBe('😀'));
    expect(screen.queryByRole('link', { name: '打开来源消息' })).toBeNull();
    expect(screen.getByText('2026-09-29T10:12:00Z')).toBeInTheDocument();
  });
  it('selects a statement from anywhere in its row except the links', async () => {
    mount();
    const row = (await screen.findByRole('button', { name: '用户今天考试' })).closest('article')!;
    await waitFor(() => expect(document.querySelector('mark[data-mark="selected"]')?.textContent).toBe('😀'));
    fireEvent.click(row.firstElementChild!);
    expect(row).toHaveClass('bg-item-current');
    expect(document.querySelector('mark[data-mark="selected"]')?.textContent).toBe('今天考试');
  });
  it('shows the passage of the selected statement on a light purple ground, not bold or underlined', async () => {
    mount();
    await screen.findByRole('button', { name: '用户今天考试' });
    await waitFor(() => expect(document.querySelector('mark[data-mark="selected"]')).not.toBeNull());
    const mark = document.querySelector('mark[data-mark="selected"]')!;
    expect(mark).toHaveClass('bg-item-current');
    expect(mark.className).not.toMatch(/underline|font-(semi)?bold/);
  });
  it('shows the passage of the selected statement on a light purple ground, not bold or underlined', async () => {
    mount();
    await screen.findByRole('button', { name: '用户今天考试' });
    await waitFor(() => expect(document.querySelector('mark[data-mark="selected"]')).not.toBeNull());
    const mark = document.querySelector('mark[data-mark="selected"]')!;
    expect(mark).toHaveClass('bg-item-current');
    expect(mark.className).not.toMatch(/underline|font-(semi)?bold/);
  });
  it('shows the passage of the selected statement on a light purple ground, not bold or underlined', async () => {
    mount();
    await screen.findByRole('button', { name: '用户今天考试' });
    await waitFor(() => expect(document.querySelector('mark[data-mark="selected"]')).not.toBeNull());
    const mark = document.querySelector('mark[data-mark="selected"]')!;
    expect(mark).toHaveClass('bg-item-current');
    expect(mark.className).not.toMatch(/underline|font-(semi)?bold/);
  });
  it('marks the hovered statement in the source apart from the selected one', async () => {
    mount();
    const row = (await screen.findByRole('button', { name: '用户今天考试' })).closest('article')!;
    await waitFor(() => expect(document.querySelector('mark[data-mark="selected"]')?.textContent).toBe('😀'));
    fireEvent.mouseEnter(row);
    expect(document.querySelector('mark[data-mark="hovered"]')?.textContent).toBe('今天考试');
    expect(document.querySelector('mark[data-mark="selected"]')?.textContent).toBe('😀');
    fireEvent.mouseLeave(row);
    expect(document.querySelector('mark[data-mark="hovered"]')).toBeNull();
    fireEvent.focus(screen.getByRole('button', { name: '用户今天考试' }));
    expect(document.querySelector('mark[data-mark="hovered"]')?.textContent).toBe('今天考试');
    fireEvent.click(screen.getByRole('button', { name: '用户今天考试' }));
    expect(document.querySelector('mark[data-mark="selected"]')).toBeNull();
    expect(document.querySelector('mark[data-mark="hovered"]')?.textContent).toBe('今天考试');
  });
  it('shows the compile status and who extracted what, when, including retractions', async () => {
    mount();
    await screen.findByText('提取记录');
    expect(screen.getByText('已提取')).toBeInTheDocument();
    expect(screen.getByText('编纂官 写入 2 条陈述')).toBeInTheDocument();
    expect(screen.getByText('入库')).toBeInTheDocument();
    expect(screen.getByText(formatDateTime('2026-08-12T12:01:40Z'))).toBeInTheDocument();
    expect(screen.getByText(`${formatDateTime('2026-09-01T08:30:00Z')} 撤回`)).toBeInTheDocument();
    expect(screen.getAllByText(/原文说的是自己/)).toHaveLength(2);
  });
});
