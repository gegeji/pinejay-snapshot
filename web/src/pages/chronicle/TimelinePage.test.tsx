import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TimelinePage, { periodYears } from './TimelinePage';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
describe('statement timeline', () => {
  it('clips overlapping periods to year, month and day filters', () => {
    expect(periodYears('2024-11', '2027-03', '2026', '2026')).toEqual([{ year: 2026, start: 1, end: 12 }]);
    expect(periodYears('2024-11', '2027-03', '2026-04', '2026-06')).toEqual([{ year: 2026, start: 4, end: 6 }]);
    const [day] = periodYears('2024-11', '2027-03', '2026-04-16', '2026-04-20');
    expect(day.start).toBe(4.5);
    expect(day.end).toBeCloseTo(4 - 10 / 30);
    expect(periodYears('2024', '2025', '2026', '2026')).toEqual([]);
  });
  it('uses available range bounds for open ends and splits leap-day periods', () => {
    expect(periodYears(null, '2027-03', '2026', '2026')).toEqual([{ year: 2026, start: 1, end: 12 }]);
    expect(periodYears('2024-11', null, '2026-03', '2026-05')).toEqual([{ year: 2026, start: 3, end: 5 }]);
    expect(periodYears(null, null, '2025-11', '2026-03')).toEqual([
      { year: 2025, start: 11, end: 12 },
      { year: 2026, start: 1, end: 3 },
    ]);
    expect(periodYears('2024-02', '2024-02', '2024-02-29', '2024-02-29')[0].start).toBeCloseTo(2 + 28 / 29);
  });
  it('passes as_of and preserves filters when opening an occurrence', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        payload: {
          view: 'timeline',
          range: { from: '2026', to: '2026' },
          occurrences: [{ id: 12, title: '筛选中的事', date: '2026-07-01', statements: 1, parts: 0 }],
          periods: [
            {
              id: 4,
              fragment_id: 9,
              subject_id: 2,
              kind: 'fact',
              content: '跨年状态',
              said_at: '2026-01-01',
              rank: 'normal',
              valid_from: '2024-11',
              valid_to: '2027-03',
            },
          ],
          unfiled: [],
          truncated: false,
        },
      }),
    });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/timeline?from=2026&to=2026&entity_id=2&as_of=2026-07-01']}>
        <TimelinePage />
      </MemoryRouter>,
    );
    await screen.findByText('跨年状态');
    expect(fetch).toHaveBeenCalledWith(
      '/api/chronicle/statement-timeline?from=2026&to=2026&entity_id=2&as_of=2026-07-01',
      expect.anything(),
    );
    expect(screen.queryByText('2024')).not.toBeInTheDocument();
    expect(screen.queryByText('2027')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '筛选中的事' })).toHaveAttribute(
      'href',
      '/m/chronicle/occurrence/12?from=2026&to=2026&entity_id=2&as_of=2026-07-01',
    );
  });
  it('splits a cross-year period into each year with independent month boundaries', () =>
    expect(periodYears('2025-11', '2026-03')).toEqual([
      { year: 2025, start: 11, end: 12 },
      { year: 2026, start: 1, end: 3 },
    ]));
  it('does not fabricate years for unknown dates', () => expect(periodYears(null, '2026')).toEqual([]));
  it('preserves year precision', () =>
    expect(periodYears('2025', '2026')).toEqual([
      { year: 2025, start: 1, end: 12 },
      { year: 2026, start: 1, end: 12 },
    ]));
  it('reads the view, shows truncation and links only complete occurrence dates to days', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        payload: {
          view: 'timeline',
          range: { from: '2025', to: '2026' },
          occurrences: [
            { id: 12, title: '模拟卷评估', date: '2026-08-12', statements: 2, parts: 0 },
            { id: 13, title: '月份不详', date: '2025', statements: 1, parts: 0 },
          ],
          periods: [
            {
              id: 4,
              fragment_id: 9,
              subject_id: 2,
              kind: 'fact',
              content: '学习日语',
              said_at: '2026-09-01',
              rank: 'normal',
              valid_from: '2025-11',
              valid_to: '2026-03',
            },
          ],
          unfiled: [],
          truncated: true,
        },
      }),
    });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/timeline?from=2025&to=2026']}>
        <TimelinePage />
      </MemoryRouter>,
    );
    await screen.findByText('结果未全部显示，请缩小时间范围。');
    expect(fetch).toHaveBeenCalledWith('/api/chronicle/statement-timeline?from=2025&to=2026', expect.anything());
    expect(screen.getByRole('link', { name: '模拟卷评估' })).toHaveAttribute(
      'href',
      '/m/chronicle/occurrence/12?from=2025&to=2026',
    );
    expect(screen.getAllByRole('link', { name: '当天原文' })).toHaveLength(1);
    expect(screen.getAllByText('2025').length).toBeGreaterThan(0);
    expect(screen.getByText('2026')).toBeInTheDocument();
  });
  it('draws a period told as ended without an end date only over its known start', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        payload: {
          view: 'timeline',
          range: { from: '2025', to: '2026' },
          occurrences: [],
          periods: [
            {
              id: 5,
              fragment_id: 9,
              subject_id: 2,
              kind: 'fact',
              content: '住在广州，已经搬走',
              said_at: '2026-09-01',
              rank: 'normal',
              valid_from: '2025-11',
              valid_to: null,
              ended: 1,
            },
          ],
          unfiled: [],
          truncated: false,
        },
      }),
    });
    render(
      <MemoryRouter initialEntries={['/m/chronicle/timeline?from=2025&to=2026']}>
        <TimelinePage />
      </MemoryRouter>,
    );
    expect((await screen.findAllByText('住在广州，已经搬走')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('2025').length).toBeGreaterThan(0);
    expect(screen.queryByText('2026')).toBeNull();
  });
});
