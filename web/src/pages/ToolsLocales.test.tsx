import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import type { ReactNode } from 'react';
import { toolsCopyResources } from '../../../src/shared/i18n/tools-copy';
import { wordCopyResources } from '../../../src/shared/i18n/word-copy';
import { widgetDetailCopyResources } from '../../../src/shared/i18n/widget-detail-copy';
import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import { message } from '../../../src/shared/i18n/messages';
import WordPage from './WordPage';
import ViewpointsPage from './ViewpointsPage';
import WidgetsPage from './WidgetsPage';

const locales = ['zh-CN', 'en', 'zh-HK', 'ja'] as const;
const engine = i18next.createInstance();
beforeAll(async () => {
  await engine.init({
    lng: 'zh-CN',
    supportedLngs: [...locales],
    fallbackLng: false,
    interpolation: { escapeValue: false },
    resources: Object.fromEntries(
      locales.map((locale) => [
        locale,
        {
          translation: {
            ...toolsCopyResources[locale].translation,
            ...wordCopyResources[locale].translation,
            ...widgetDetailCopyResources[locale].translation,
            ...productErrorResources[locale].translation,
          },
        },
      ]),
    ),
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  await act(async () => {
    await engine.changeLanguage('zh-CN');
  });
});
async function language(locale: string) {
  await act(async () => {
    await engine.changeLanguage(locale);
  });
}
function mount(children: ReactNode) {
  return render(<I18nextProvider i18n={engine}>{children}</I18nextProvider>);
}
const response = (data: unknown) => ({ ok: true, status: 200, json: async () => data });

describe('tool pages preserve business state during four-language switches', () => {
  it('keeps the selected source and expanded word batch without reading again', async () => {
    const fetch = vi.fn().mockResolvedValue(
      response({
        phrases: { entries: [], total: 0, topics: [], nextOffset: null },
        readErrors: [],
        eudic: {
          available: true,
          source: 'database',
          sourceLabel: '欧路词库',
          snapshotId: 'synthetic',
          importedAt: '',
          total: 24,
          words: Array.from({ length: 24 }, (_, n) => ({
            word: `word-${n}`,
            phon: '',
            exp: '原始学习材料',
            context: '',
            star: 1,
            addTime: '',
          })),
          mode: 'shuffle',
          batch: { index: 0, count: 1 },
          nextOffset: null,
        },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    mount(
      <MemoryRouter initialEntries={['/word?source=eudic']}>
        <WordPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '显示本批其余 16 个' }));
    for (const locale of locales) {
      await language(locale);
      expect(screen.getByText('word-23')).toBeInTheDocument();
      expect(screen.getAllByText('原始学习材料')).toHaveLength(24);
      expect(screen.getByRole('tab', { selected: true })).toHaveTextContent(
        locale === 'ja' ? 'Eudic単語' : locale === 'en' ? 'Eudic words' : locale === 'zh-HK' ? '歐路生詞' : '欧路生词',
      );
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('keeps topic selection and original viewpoint text', async () => {
    const fetch = vi.fn().mockResolvedValue(
      response({
        entries: [
          {
            id: 'v',
            createdAt: '',
            question: 'Original question',
            viewpoint: '原始观点',
            language: 'zh',
            topic: 'Raw topic',
            source: { title: 'Original article', url: '', author: '', publication: '', location: '', date: '' },
            quote: 'Raw quote',
            tags: [],
          },
        ],
        total: 1,
        topics: [],
        readErrors: [],
        nextOffset: null,
      }),
    );
    vi.stubGlobal('fetch', fetch);
    mount(
      <MemoryRouter>
        <ViewpointsPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('tab', { name: 'Raw topic 1' }));
    for (const locale of locales) {
      await language(locale);
      expect(screen.getByRole('tab', { name: 'Raw topic 1', selected: true })).toBeInTheDocument();
      expect(screen.getByText('原始观点')).toBeInTheDocument();
      expect(screen.getByText('Original question')).toBeInTheDocument();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('retains a server confirmation and opId across switches, then renders typed delete failure', async () => {
    const widget = {
      id: 'widget_demo',
      title: '原始标题',
      description: 'Original caption',
      createdAt: 1,
      status: 'published',
      createdByAgentGroup: 'demo',
      createdBySession: null,
      origin: 'agent',
      artifactKind: null,
    };
    const failure = productFailure('tools_widget_delete_failed', {});
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        response({ widgets: [widget], nextCursor: null, counts: { total: 1, byAgentGroup: { demo: 1 }, names: {} } }),
      )
      .mockResolvedValueOnce(
        response({
          requiresConfirm: true,
          summary: 'compatibility summary',
          summaryMessage: message('tools.deleteScope', { id: widget.id }),
        }),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'private diagnostic', errorCode: failure.code, errorMessage: failure.message }),
      });
    vi.stubGlobal('fetch', fetch);
    mount(
      <MemoryRouter>
        <WidgetsPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: '删除 原始标题' }));
    await waitFor(() => expect(document.querySelector('[data-confirm-summary]')).toHaveTextContent('HTML'));
    for (const locale of locales) {
      await language(locale);
      expect(screen.getByText('原始标题')).toBeInTheDocument();
      expect(document.querySelector('[data-confirm-summary]')).toHaveTextContent('widget_demo');
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: '削除を確定' }));
    await screen.findByText('ウィジェットを削除できませんでした');
    expect(screen.queryByText('private diagnostic')).toBeNull();
    const probe = JSON.parse(fetch.mock.calls[1][1].body),
      confirm = JSON.parse(fetch.mock.calls[2][1].body);
    expect(confirm).toEqual({ opId: probe.opId, confirm: true });
    await language('en');
    expect(screen.getByText('Could not delete the widget')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

it('keeps the panel detail iframe and server confirmation through four languages', async () => {
  const { default: WidgetDetailPage } = await import('./WidgetDetailPage');
  const { Route, Routes } = await import('react-router-dom');
  const widget = {
    id: 'widget_detail',
    title: '原始 Widget 标题',
    description: 'Original generated caption',
    status: 'published',
    createdAt: 1,
    createdByAgentGroup: 'demo',
  };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response({ widget }))
    .mockResolvedValueOnce(
      response({
        requiresConfirm: true,
        summary: 'legacy',
        summaryMessage: message('tools.deleteScope', { id: widget.id }),
      }),
    );
  vi.stubGlobal('fetch', fetch);
  mount(
    <MemoryRouter initialEntries={['/widgets/widget_detail']}>
      <Routes>
        <Route path="/widgets/:id" element={<WidgetDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: widget.title });
  const iframe = screen.getByTitle(widget.title);
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  await waitFor(() => expect(document.querySelector('[data-confirm-summary]')).toHaveTextContent('widget_detail'));
  for (const locale of locales) {
    await language(locale);
    expect(screen.getByTitle(widget.title)).toBe(iframe);
    expect(iframe).toHaveAttribute('src', '/widget/widget_detail');
    expect(document.querySelector('[data-confirm-summary]')).toHaveTextContent('widget_detail');
    expect(screen.getByRole('heading', { name: widget.title })).toBeInTheDocument();
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('redraws an existing detail HTTP failure without another request or raw internal text', async () => {
  const { default: WidgetDetailPage } = await import('./WidgetDetailPage');
  const { Route, Routes } = await import('react-router-dom');
  const failure = productFailure('tools_widgets_read_failed', {});
  const fetch = vi.fn().mockResolvedValue({
    ok: false,
    status: 500,
    json: async () => ({ error: 'internal diagnostic', errorCode: failure.code, errorMessage: failure.message }),
  });
  vi.stubGlobal('fetch', fetch);
  mount(
    <MemoryRouter initialEntries={['/widgets/widget_detail']}>
      <Routes>
        <Route path="/widgets/:id" element={<WidgetDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText('无法读取可视化组件');
  for (const locale of locales) {
    await language(locale);
    expect(screen.getByText(engine.t('productError.toolsWidgetsReadFailed'))).toBeInTheDocument();
    expect(screen.queryByText('internal diagnostic')).toBeNull();
  }
  expect(fetch).toHaveBeenCalledTimes(1);
});
