import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import StatementSearchPage from './StatementSearchPage';
import DayPage from './DayPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const response = (payload: unknown) => ({ ok: true, json: async () => ({ ok: true, payload }) });
const table = (heading: string, rows: Array<Record<string, unknown>>) => ({
  heading,
  table: { columns: Object.keys(rows[0] ?? { id: 0 }), rows },
});

describe('search page', () => {
  it('orders the tabs and the result groups the same way and counts each group', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      response({
        sections: [
          table('Entities', [
            { id: 1, type: 'person', display_name: '示例人物' },
            { id: 3, type: 'group', display_name: '示例群体' },
            { id: 4, type: 'ghost', display_name: '示例未知类型' },
            { id: 2, type: 'occurrence', display_name: '示例事件' },
          ]),
          table('Statements', []),
          table('Fragments', [{ id: 7, conversation_date: '2026-08-12', text_preview: '示例原文片段' }]),
        ],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/search?q=示例']}>
        <StatementSearchPage />
      </MemoryRouter>,
    );
    await screen.findByText('示例人物');
    expect(screen.getByText('编年史')).toBeInTheDocument();
    const tabs = screen
      .getAllByRole('button', { pressed: true })
      .concat(screen.getAllByRole('button', { pressed: false }));
    expect(tabs.map((tab) => tab.textContent)).toEqual(['全部5', '实体3', '事件1', '陈述0', '原文1']);
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(['实体3', '事件1', '原文1']);
    expect(screen.getByText('群体')).toBeInTheDocument();
    expect(screen.getByText('ghost')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^事件/ }));
    expect(screen.queryByText('示例人物')).not.toBeInTheDocument();
    expect(screen.getByText('示例事件')).toBeInTheDocument();
  });

  it('marks an entity the archive records as ended beside its type', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      response({
        sections: [
          table('Entities', [
            { id: 1, type: 'place', display_name: '示例老房子', ended: true },
            { id: 2, type: 'place', display_name: '示例新房子', ended: false },
          ]),
          table('Statements', []),
          table('Fragments', []),
        ],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/search?q=示例']}>
        <StatementSearchPage />
      </MemoryRouter>,
    );
    await screen.findByText('示例老房子');
    expect(screen.getByText('地点，已结束')).toBeInTheDocument();
    expect(screen.getAllByText('地点')).toHaveLength(1);
  });

  it('shows one centred line and no tabs when nothing matches', async () => {
    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(
        response({ sections: [table('Entities', []), table('Statements', []), table('Fragments', [])] }),
      );
    const { container } = render(
      <MemoryRouter initialEntries={['/m/chronicle/search?q=没有']}>
        <StatementSearchPage />
      </MemoryRouter>,
    );
    const line = await screen.findByText('没有匹配的记录。');
    expect(line).toHaveAttribute('data-empty-line');
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(container.querySelectorAll('h2')).toHaveLength(0);
  });
});

describe('day page', () => {
  it('writes the weekday beside the date and replaces an empty table with one line', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      response({
        view: 'day',
        date: '2026-10-03',
        previous: '2026-10-01',
        next: null,
        fragments: [],
        occurrences: [],
      }),
    );
    render(
      <MemoryRouter initialEntries={['/m/chronicle/day/2026-10-03']}>
        <Routes>
          <Route path="/m/chronicle/day/:date" element={<DayPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { level: 1, name: /2026-10-03/ })).toBeInTheDocument();
    expect(screen.getByText('周六')).toBeInTheDocument();
    expect(screen.getByText('没有匹配的记录。')).toHaveAttribute('data-empty-line');
  });
});
