import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DayPage from './DayPage';
import { webI18n } from '../../i18n';

const fragment = (id: number, version: { version: number; total: number } | null) => ({
  id,
  raw_text: `片段${id}`,
  said_at: '2026-10-03',
  created_at: '2026-10-03T12:00:00Z',
  version,
  statements: [],
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('DayPage', () => {
  it('marks a fragment that has other versions and only that one', async () => {
    await webI18n.changeLanguage('zh-CN');
    const payload = {
      view: 'day',
      date: '2026-10-03',
      previous: null,
      next: null,
      fragments: [fragment(1, { version: 1, total: 2 }), fragment(2, null)],
      occurrences: [],
    };
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, payload }) });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/day/2026-10-03']}>
        <Routes>
          <Route path="/m/chronicle/day/:date" element={<DayPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('片段1')).toBeTruthy();
    expect(screen.getAllByText('第 1 版，共 2 版')).toHaveLength(1);
  });

  it('links a statement from an earlier version of the same day to that version', async () => {
    await webI18n.changeLanguage('zh-CN');
    const statement = {
      id: 7,
      fragment_id: 1,
      subject_id: 2,
      kind: 'fact',
      content: '示例陈述',
      said_at: '2026-10-03',
      rank: 'normal',
      excerpt: '片段',
    };
    const payload = {
      view: 'day',
      date: '2026-10-03',
      previous: null,
      next: null,
      fragments: [{ ...fragment(2, { version: 2, total: 2 }), statements: [statement] }],
      occurrences: [],
    };
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, payload }) });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/day/2026-10-03']}>
        <Routes>
          <Route path="/m/chronicle/day/:date" element={<DayPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const link = (await screen.findByText('示例陈述')).closest('a')!;
    expect(link.getAttribute('href')).toContain('/1');
    expect(link.getAttribute('href')).not.toContain('/2');
  });
});
