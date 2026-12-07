import i18next from 'i18next';
import { initReactI18next, I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { renderMessage } from '../../../../src/shared/i18n/render';
import type { MessageRef } from '../../../../src/shared/i18n/messages';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { productErrorResources } from '../../../../src/shared/i18n/product-error-copy';
import {
  chronicleStatementsCopyDefinitions,
  chronicleStatementsCopyResources,
} from '../../../../src/shared/i18n/chronicle-statements-copy';
import {
  chroniclePagesCopyDefinitions,
  chroniclePagesCopyResources,
} from '../../../../src/shared/i18n/chronicle-pages-copy';
import {
  chronicleTimelineCopyDefinitions,
  chronicleTimelineCopyResources,
} from '../../../../src/shared/i18n/chronicle-timeline-copy';
import {
  chronicleFragmentsCopyDefinitions,
  chronicleFragmentsCopyResources,
} from '../../../../src/shared/i18n/chronicle-fragments-copy';
import { commonControlsResources } from '../../../../src/shared/i18n/resources';
import StatementsPage from './StatementsPage';
import StatementSearchPage from './StatementSearchPage';
import TimelinePage from './TimelinePage';
import FragmentDetailPage from './FragmentDetailPage';
import DayPage from './DayPage';
import FragmentsPage from './FragmentsPage';
import ChronicleChatPage from './ChronicleChatPage';

const locales = ['zh-CN', 'en', 'zh-HK', 'ja'] as const;
const bundles = [
  chronicleStatementsCopyResources,
  chroniclePagesCopyResources,
  chronicleTimelineCopyResources,
  chronicleFragmentsCopyResources,
  productErrorResources,
  commonControlsResources,
];
async function engine() {
  const result = i18next.createInstance();
  await result.use(initReactI18next).init({
    resources: Object.fromEntries(
      locales.map((locale) => [
        locale,
        { translation: Object.assign({}, ...bundles.map((bundle) => bundle[locale].translation)) },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    interpolation: { escapeValue: false },
  });
  return result;
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Chronicle reading four-language contracts', () => {
  it('renders all declarations in each locale with typed parameters and plural counts', async () => {
    const i18n = await engine();
    const missing = vi.fn();
    const definitions = {
      ...chronicleStatementsCopyDefinitions,
      ...chroniclePagesCopyDefinitions,
      ...chronicleTimelineCopyDefinitions,
      ...chronicleFragmentsCopyDefinitions,
    };
    expect(Object.keys(definitions)).toHaveLength(342);
    for (const locale of locales) {
      await i18n.changeLanguage(locale);
      for (const [key, definition] of Object.entries(definitions)) {
        for (const n of [0, 1, 2]) {
          const params = Object.fromEntries(
            Object.entries(definition).map(([name, type]) => [name, type === 'number' ? n : 'raw-' + name]),
          );
          const value = renderMessage(i18n, { key, params } as MessageRef, missing);
          expect(value).not.toBe(key);
          expect(value).not.toContain('{{');
        }
      }
    }
    expect(missing).not.toHaveBeenCalled();
  });
  it.each([
    ['/statements', StatementsPage],
    ['/search?q=raw-query', StatementSearchPage],
    ['/timeline?from=2026&to=2026', TimelinePage],
    ['/fragment/9', FragmentDetailPage],
    ['/day/2026-09-14', DayPage],
  ] as const)('hot-switches the mounted %s read failure without fetching or changing inputs', async (path, Page) => {
    const i18n = await engine();
    const failure = productFailure('chronicle_not_found', {});
    const fetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => ({
        ok: false,
        code: 'CHRONICLE_NOT_FOUND',
        error: 'private internal detail',
        errorCode: failure.code,
        errorMessage: failure.message,
      }),
    }));
    vi.stubGlobal('fetch', fetch);
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/fragment/:id" element={<Page />} />
            <Route path="/day/:date" element={<Page />} />
            <Route path="*" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByRole('alert');
    const requests = fetch.mock.calls.length;
    const inputs = [...document.querySelectorAll('input')].map((input) => input.value);
    for (const locale of locales) {
      await act(() => i18n.changeLanguage(locale));
      expect(screen.getByRole('alert')).toHaveTextContent(
        productErrorResources[locale].translation.productError.chronicleNotFound,
      );
      expect(screen.queryByText(/private internal detail/)).toBeNull();
      expect([...document.querySelectorAll('input')].map((input) => input.value)).toEqual(inputs);
      expect(fetch).toHaveBeenCalledTimes(requests);
    }
  });
  it('keeps the source filter open and material unchanged while weekday and fragment chrome switch', async () => {
    const i18n = await engine();
    const fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        payload: {
          columns: [],
          rows: [
            {
              id: 9,
              text_preview: 'raw material 日本語 简体',
              source_flags: 'self',
              conversation_date: '2026-09-14',
              created_at: '2026-09-14T01:00:00Z',
              statement_status: 'extracted',
              statement_count: 1,
            },
          ],
        },
      }),
    }));
    vi.stubGlobal('fetch', fetch);
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <FragmentsPage />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await screen.findByRole('rowheader');
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    const requests = fetch.mock.calls.length;
    for (const locale of locales) {
      await act(() => i18n.changeLanguage(locale));
      expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument();
      expect(screen.getByText(/raw material 日本語 简体/)).toBeInTheDocument();
      expect(screen.getByRole('rowheader')).not.toHaveTextContent('曜日曜日');
      if (locale === 'ja') expect(screen.getByRole('rowheader')).toHaveTextContent('2026-09-14（月曜日）');
      if (locale === 'zh-HK') expect(screen.getByRole('rowheader')).toHaveTextContent('星期一');
      expect(fetch).toHaveBeenCalledTimes(requests);
    }
  });
  it('keeps a failed send separate from conversation reading and does not resend during language changes', async () => {
    const i18n = await engine();
    const failure = productFailure('chronicle_chat_unavailable', {});
    class FakeEventSource {
      onmessage = null;
      onerror = null;
      close() {}
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const fetch = vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? {
            ok: false,
            status: 503,
            json: async () => ({
              ok: false,
              error: 'web channel not ready',
              errorCode: failure.code,
              errorMessage: failure.message,
            }),
          }
        : {
            ok: true,
            status: 200,
            json: async () =>
              url.endsWith('/messages')
                ? { messages: [{ role: 'user', content: 'raw question', timestamp: '2026-09-14T01:00:00Z' }] }
                : {
                    conversations: [
                      {
                        thread_id: 'synthetic-thread',
                        title: 'raw title',
                        last_active_at: '2026-09-14T01:00:00Z',
                        created_at: '2026-09-14T01:00:00Z',
                      },
                    ],
                  },
          },
    );
    vi.stubGlobal('fetch', fetch);
    render(
      <I18nextProvider i18n={i18n}>
        <ChronicleChatPage />
      </I18nextProvider>,
    );
    await screen.findByText('raw question');
    const composer = screen.getByRole('textbox', {
      name: chroniclePagesCopyResources['zh-CN'].translation.chronicleChat.composer,
    });
    fireEvent.change(composer, { target: { value: 'new raw question' } });
    fireEvent.click(
      screen.getByRole('button', { name: chroniclePagesCopyResources['zh-CN'].translation.chronicleChat.send }),
    );
    await screen.findByRole('alert');
    const requests = fetch.mock.calls.length;
    for (const locale of locales) {
      await act(() => i18n.changeLanguage(locale));
      expect(screen.getByRole('alert')).toHaveTextContent(
        productErrorResources[locale].translation.productError.chronicleChatUnavailable,
      );
      expect(screen.getByText('raw question')).toBeInTheDocument();
      expect(fetch).toHaveBeenCalledTimes(requests);
    }
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
});

it.each(['statements', 'search', 'timeline', 'fragment', 'day'] as const)(
  'preserves %s material, dates, filters and expansion during four-language switching',
  async (kind) => {
    const i18n = await engine();
    const statement = {
      id: 4,
      fragment_id: 9,
      subject_id: 2,
      subject: 'raw person',
      kind: 'view',
      content: 'raw statement 日本語 简体',
      said_at: '2026-09-14',
      rank: 'normal',
      created_at: '2026-09-14T01:00:00Z',
      created_by: 'raw actor',
    };
    const fragment = {
      id: 9,
      raw_text: 'raw source 日本語 简体',
      said_at: '2026-09-14',
      created_at: '2026-09-14T01:00:00Z',
      is_self: 1,
      statement_status: 'extracted',
    };
    const sections = [
      { heading: 'Entities', table: { columns: [], rows: [] } },
      { heading: 'Place entities', table: { columns: [], rows: [] } },
      { heading: 'Statements', table: { columns: [], rows: [statement] } },
    ];
    const payloads = {
      statements: { view: 'statements', total: 1, limit: 50, offset: 0, rows: [statement] },
      search: { sections },
      timeline: {
        view: 'timeline',
        range: { from: '2026', to: '2026' },
        periods: [],
        unfiled: [],
        truncated: false,
        occurrences: [{ id: 12, title: 'raw occurrence 日本語 简体', date: '2026-09-14', statements: 1, parts: 1 }],
      },
      fragment: { view: 'fragment', fragment, source: { documents: [] }, statements: [statement], references: [] },
      day: {
        view: 'day',
        date: '2026-09-14',
        previous: '2026-09-13',
        next: null,
        fragments: [{ ...fragment, statements: [statement] }],
        occurrences: [],
      },
    };
    const fetch = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        payload: url.includes('/clarification-requests') ? { columns: [], rows: [] } : payloads[kind],
      }),
    }));
    vi.stubGlobal('fetch', fetch);
    const Page = {
      statements: StatementsPage,
      search: StatementSearchPage,
      timeline: TimelinePage,
      fragment: FragmentDetailPage,
      day: DayPage,
    }[kind];
    const path = {
      statements: '/statements?since=2026-01-01',
      search: '/search?q=raw-query',
      timeline: '/timeline?from=2026&to=2026',
      fragment: '/fragment/9#statement-4',
      day: '/day/2026-09-14',
    }[kind];
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/fragment/:id" element={<Page />} />
            <Route path="/day/:date" element={<Page />} />
            <Route path="*" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </I18nextProvider>,
    );
    const material = kind === 'timeline' ? 'raw occurrence 日本語 简体' : 'raw statement 日本語 简体';
    await screen.findAllByText(material);
    const detail = document.querySelector('details');
    if (detail) {
      detail.open = true;
      fireEvent(detail, new Event('toggle'));
    }
    if (detail || kind === 'fragment') await waitFor(() => expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(2));
    await act(async () => {
      await Promise.resolve();
    });
    const inputs = [...document.querySelectorAll('input')].map((input) => input.value);
    const requests = fetch.mock.calls.length;
    for (const locale of locales) {
      await act(() => i18n.changeLanguage(locale));
      expect(screen.getAllByText(material).length).toBeGreaterThan(0);
      expect([...document.querySelectorAll('input')].map((input) => input.value)).toEqual(inputs);
      expect(fetch).toHaveBeenCalledTimes(requests);
      if (detail) {
        expect(document.querySelector('details')).toBe(detail);
        expect(detail.open).toBe(true);
      }
      if (kind === 'fragment') expect(screen.getByText('raw source 日本語 简体')).toBeInTheDocument();
    }
  },
);
