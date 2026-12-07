import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import OccurrencePage from './OccurrencePage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const part = (id: number, title: string, date: string | null, to: string | null, people: string[], place?: string) => ({
  id,
  title,
  date,
  time: date && to ? { from: date, to } : null,
  statements: 1,
  parts: 0,
  people: people.map((name, i) => ({ id: 100 + i, name })),
  place: place ? { id: 200, name: place } : null,
});

const statement = (id: number, content: string, extra: Record<string, unknown> = {}) => ({
  id,
  fragment_id: 900 + id,
  subject_id: 1,
  subject: '示例外婆',
  kind: 'happened',
  content,
  said_at: '2026-10-03 20:15',
  rank: 'normal',
  holder: '示例你',
  holder_id: 2,
  ...extra,
});

const occurrence = {
  view: 'occurrence',
  occurrence: { id: 990001, title: '示例寿宴', date: '2026-10-03' },
  time: { from: '2026-10-03', to: '2026-10-03' },
  place: null,
  fulfills: null,
  parent: null,
  people: [{ id: 100, name: '示例外婆' }],
  parts: [
    part(1, '布置院子', '2026-10-02', '2026-10-02', ['示例爸爸'], '示例老家'),
    part(2, '亲戚留宿', '2026-10-02', '2026-10-04', ['示例小舅']),
    part(3, '送外婆回家', '2026-10-04', '2026-10-04', []),
    part(4, '收到围巾', null, null, ['示例外婆']),
  ],
  tellings: [{ said_at: '2026-10-03', statements: [statement(1, '寿宴来了五十多人。', { rank: 'deprecated' })] }],
  links: [],
};

function stub() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const payload = url.includes('/clarification-requests')
      ? {
          columns: ['id', 'question', 'total_count'],
          rows: [{ id: 7, question: '示例：到场人数有两种说法。', total_count: 1 }],
        }
      : occurrence;
    return { ok: true, json: async () => ({ ok: true, payload }) } as Response;
  });
}

describe('occurrence page with parts', () => {
  it('shows the open check, the field row and the parts by day with the multi-day part as a bar', async () => {
    stub();
    render(
      <MemoryRouter initialEntries={['/m/chronicle/occurrence/990001']}>
        <Routes>
          <Route path="/m/chronicle/occurrence/:id" element={<OccurrencePage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { level: 1, name: '示例寿宴' })).toBeInTheDocument();
    expect(await screen.findByText('1 条核查发现待处理：示例：到场人数有两种说法。')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '查看核查' })).toHaveAttribute('href', '/m/chronicle/clarifications/7');
    expect(screen.getByText('记录').nextElementSibling).toHaveTextContent('1 条陈述、1 段原文');
    const list = document.querySelector('[data-parts-list]') as HTMLElement;
    expect(within(list).getAllByText(/^10-0\d$/)).toHaveLength(2);
    expect(within(list).getByText('亲戚留宿').closest('div')!.className).toContain('bg-accent-soft');
    expect(within(list).getByText(/三天/)).toBeInTheDocument();
    expect(screen.getByText('收到围巾').closest('div')!.className).toContain('border-dashed');
  });
});
