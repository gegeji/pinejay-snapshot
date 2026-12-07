import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act, fireEvent } from '@testing-library/react';
import { coursesResources } from '../../../../src/shared/i18n/courses-copy';
import { productErrorResources } from '../../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import type { CourseListItem } from '../../hooks/useCourses';
import CoursesPage from './CoursesPage';

afterEach(() => vi.restoreAllMocks());

function course(overrides: Partial<CourseListItem> = {}): CourseListItem {
  return {
    courseKey: 'course_art',
    title: '艺术导论',
    planMode: 'runtime',
    lifecycleStatus: 'active',
    purpose: '学习如何观看、描述和解释艺术作品。',
    currentPosition: {
      state: 'active',
      pathEntryId: 'ways-of-seeing',
      pathEntryLabel: '观看与描述',
      focusOutcomes: [],
      detourQuestion: null,
      lastDeliverySummary: '区分描述和解释。',
      updatedAt: '2026-08-01T10:00:00.000Z',
    },
    learnedSectionCount: 4,
    studyTime: { last7dMinutes: 95 },
    usage: {
      allTime: {
        tokensIn: 4_000,
        tokensOut: 1_000,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        cacheReadKnownTurns: 5,
        cacheWriteKnownTurns: 0,
        costUsd: 1.25,
        costKnown: true,
        costKnownTurns: 5,
        estimatedCostUsd: 0,
        turnCount: 5,
      },
      last7d: {
        tokensIn: 1_200,
        tokensOut: 300,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        cacheReadKnownTurns: 2,
        cacheWriteKnownTurns: 0,
        costUsd: 0.4,
        costKnown: true,
        costKnownTurns: 2,
        estimatedCostUsd: 0,
        turnCount: 2,
      },
    },
    updatedAt: '2026-08-01T10:00:00.000Z',
    readErrors: [],
    ...overrides,
  };
}

function stub(courses: CourseListItem[], usageAccountingCutoverAt?: string): void {
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ courses, usageAccountingCutoverAt }),
  })) as unknown as typeof fetch;
}

describe('CoursesPage', () => {
  it('shows current learning position and learned-section count without a numeric progress score', async () => {
    stub([course()]);
    render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('艺术导论')).toBeTruthy());
    expect(screen.getByText('观看与描述')).toBeTruthy();
    const row = document.querySelector('[data-course-row]') as HTMLElement;
    expect(row.textContent).toContain('4 节');
    expect(screen.getAllByText('已讲小节')).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/\d+%|掌握度|熟练度/);
    expect(screen.getByRole('link', { name: /艺术导论/ }).getAttribute('href')).toBe('/courses/course_art');
    expect(row.querySelector('.border-b')).toBeNull();
    expect(row.querySelector('a')?.className).not.toMatch(/rounded|bg-item-current/);
    const usageSummary = document.querySelector('[data-course-usage-summary]');
    expect(usageSummary).not.toBeNull();
    expect(within(usageSummary as HTMLElement).getByText('近 7 日')).toBeTruthy();
    expect(within(usageSummary as HTMLElement).getByText('约 1.6 小时')).toBeTruthy();
    expect(usageSummary).not.toHaveTextContent(/tokens/);
    expect(within(usageSummary as HTMLElement).getByText('累计成本')).toBeTruthy();
  });

  it('says 未记录 when no course has study time and never shows it as zero', async () => {
    stub([course({ studyTime: { last7dMinutes: null } }), course({ courseKey: 'course_two', studyTime: undefined })]);
    render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    const usageSummary = (await waitFor(() => {
      const el = document.querySelector('[data-course-usage-summary]');
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expect(within(usageSummary).getByText('未记录')).toBeTruthy();
    expect(usageSummary).not.toHaveTextContent(/(^|\D)0 分钟/);
  });

  it('totals the known courses and says how many have a record', async () => {
    stub([
      course({ studyTime: { last7dMinutes: 20 } }),
      course({ courseKey: 'course_two', studyTime: { last7dMinutes: null } }),
    ]);
    render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    const usageSummary = (await waitFor(() => {
      const el = document.querySelector('[data-course-usage-summary]');
      expect(el).not.toBeNull();
      return el;
    })) as HTMLElement;
    expect(within(usageSummary).getByText('约 20 分钟')).toBeTruthy();
    expect(within(usageSummary).getByText('1 / 2 门课有记录')).toBeTruthy();
  });

  it('keeps the list readable while a rolling deploy still returns the pre-usage wire', async () => {
    stub([{ ...course(), usage: undefined } as unknown as CourseListItem]);
    render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('艺术导论')).toBeTruthy());
    expect(screen.getAllByText('0 / 1 门有用量记录')).toHaveLength(1);
    const usageSummary = document.querySelector('[data-course-usage-summary]') as HTMLElement;
    expect(usageSummary).not.toBeNull();
    expect(within(usageSummary).getAllByText('未知').length).toBeGreaterThan(0);
    expect(usageSummary).not.toHaveTextContent(/0 tokens · 0 回合/);
  });

  it('labels an accumulated cost as a lower bound when old turns use the prior accounting rule', async () => {
    stub(
      [course({ usage: { ...course().usage, allTime: { ...course().usage.allTime, hasPreCutoverTurns: true } } })],
      '2026-09-08T18:08:18.000Z',
    );
    render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    await screen.findByText(/累计成本为下限：配置的统计分界为 2026\/09\/09 02:08/);
    const usageSummary = document.querySelector('[data-course-usage-summary]') as HTMLElement;
    expect(within(usageSummary).getByText('≥ $1.25')).toBeTruthy();
    const row = document.querySelector('[data-course-row]') as HTMLElement;
    expect(within(row).getByText('≥ $1.25')).toBeTruthy();
  });

  it('states planning directly and renders an explicit empty state', async () => {
    stub([
      course({
        lifecycleStatus: 'planning',
        learnedSectionCount: 0,
        currentPosition: {
          state: 'planning',
          pathEntryId: null,
          pathEntryLabel: null,
          focusOutcomes: [],
          detourQuestion: null,
          lastDeliverySummary: null,
          updatedAt: null,
        },
      }),
    ]);
    const first = render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('正在制定课程计划')).toBeTruthy());
    first.unmount();

    stub([]);
    render(
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText('还没有课程频道')).toBeTruthy());
  });
});

describe('course language changes', () => {
  it('keeps the selected lifecycle and data without refetching in four languages', async () => {
    stub([course(), course({ courseKey: 'planned', title: '原文标题', lifecycleStatus: 'planning' })]);
    const engine = i18next.createInstance();
    await engine.init({
      lng: 'zh-CN',
      fallbackLng: false,
      resources: coursesResources,
      interpolation: { escapeValue: false },
    });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <CoursesPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText('原文标题');
    fireEvent.click(screen.getByRole('tab', { name: '计划中 1' }));
    for (const [locale, title, tab] of [
      ['en', 'Courses', 'Planning 1'],
      ['zh-HK', '課程', '計劃中 1'],
      ['ja', 'コース', '計画中 1'],
      ['zh-CN', '课程', '计划中 1'],
    ]) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('heading', { name: title })).toBeTruthy();
      expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('原文标题')).toBeTruthy();
      expect(document.querySelector('[data-course-row="course_art"]')).toBeNull();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rerenders the producer error in the current language without a new request', async () => {
    const failure = productFailure('course_read_failed', {});
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: 'private diagnostic', errorCode: failure.code, errorMessage: failure.message }),
    })) as unknown as typeof fetch;
    const engine = i18next.createInstance();
    const resources = Object.fromEntries(
      Object.keys(coursesResources).map((locale) => [
        locale,
        {
          translation: {
            ...coursesResources[locale as keyof typeof coursesResources].translation,
            ...productErrorResources[locale as keyof typeof productErrorResources].translation,
          },
        },
      ]),
    );
    await engine.init({ lng: 'zh-CN', fallbackLng: false, resources, interpolation: { escapeValue: false } });
    render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter>
          <CoursesPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByText(/课程读取失败/);
    await act(() => engine.changeLanguage('ja'));
    expect(screen.getByText(/コースを読み込めません/)).toBeTruthy();
    expect(screen.queryByText(/private diagnostic/)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

it('renders the single course total in natural English', async () => {
  stub([course()]);
  const engine = i18next.createInstance();
  await engine.init({
    lng: 'en',
    fallbackLng: false,
    resources: coursesResources,
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={engine}>
      <MemoryRouter>
        <CoursesPage />
      </MemoryRouter>
    </I18nextProvider>,
  );
  expect(await screen.findByText('Total across 1 course')).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
});
