import i18next, { type i18n } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { shellResources } from '../../../src/shared/i18n/shell-copy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import AppLayout from './AppLayout';

vi.mock('next-themes', () => ({ useTheme: () => ({ theme: 'dark', setTheme: vi.fn() }) }));
vi.mock('../hooks/useKeyboardMap', () => ({ useKeyboardMap: () => undefined }));
const snapshotControl = vi.hoisted(() => ({ real: false }));
vi.mock('../hooks/useSnapshotV2', async (importOriginal) => {
  const original = await importOriginal<typeof import('../hooks/useSnapshotV2')>();
  return {
    ...original,
    useSnapshotV2: () =>
      snapshotControl.real
        ? original.useSnapshotV2()
        : {
            data: {
              generatedAt: '2026-09-13T00:00:00.000Z',
              readErrors: [],
              summary: { sessions: { running: 0, attention: 0 } },
              usage: { readError: null },
            },
            error: null,
            refresh: vi.fn(),
          },
  };
});
vi.mock('../hooks/useRealtimeSignal', () => ({ useRealtimeSignal: () => undefined }));
vi.mock('./AppSidebar', () => ({ AppSidebar: () => <aside />, MobileNav: () => null }));
vi.mock('./runtime-board/CriticalAnnouncer', () => ({ CriticalAnnouncer: () => null }));
vi.mock('./runtime-board/KbdCheatSheet', () => ({ KbdCheatSheet: () => null }));
vi.mock('./SnapshotEmbed', () => ({ SnapshotEmbed: () => null }));

function renderAt(path: string, engine?: i18n) {
  const tree = (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AppLayout />}>
          <Route path="*" element={<h1>Page content</h1>} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  return render(engine ? <I18nextProvider i18n={engine}>{tree}</I18nextProvider> : tree);
}

describe('AppLayout content without a global toolbar', () => {
  it.each([
    '/',
    '/problems',
    '/sessions',
    '/sessions/session-1',
    '/server-login',
    '/development/approvals',
    '/memory',
    '/memory/memories/mem-1',
    '/memory/memories/mem-1/',
    '/memory/settings',
    '/memory/memories/',
    '/memory/memories/mem-1/extra',
    '/development',
    '/usage',
    '/groups',
    '/widgets',
    '/courses',
    '/docs',
    '/m/chronicle/system-checks',
  ])('starts the content column with the page on %s', (path) => {
    renderAt(path);
    const main = screen.getByRole('main');
    expect(main.parentElement?.firstElementChild).toBe(main);
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Page content' })).toBeInTheDocument();
  });
});

afterEach(() => {
  snapshotControl.real = false;
  vi.unstubAllGlobals();
});

describe('Shell snapshot state in an isolated four-language engine', () => {
  it.each([403, 503])(
    'repaints the existing HTTP %s banner and main landmark without another snapshot request',
    async (status) => {
      snapshotControl.real = true;
      const fetchSnapshot = vi.fn(async () => new Response('', { status }));
      vi.stubGlobal('fetch', fetchSnapshot);
      const engine = i18next.createInstance();
      await engine.init({
        resources: shellResources,
        lng: 'zh-CN',
        fallbackLng: false,
        interpolation: { escapeValue: false },
      });
      renderAt('/groups', engine);
      const messages = {
        'zh-CN': ['运行快照访问被拒绝，请刷新页面后重试。', '运行快照暂不可用，正在重试…', 'Agent 运行区'],
        en: [
          'Runtime snapshot access was denied. Refresh the page and retry.',
          'Runtime snapshot is unavailable. Retrying…',
          'Agent runtime',
        ],
        'zh-HK': ['無法存取運行快照，請重新整理頁面後再試。', '暫時無法取得運行快照，正在重試…', 'Agent 運行區'],
        ja: [
          '稼働状況のスナップショットにアクセスできません。ページを再読み込みして、もう一度お試しください。',
          '稼働状況のスナップショットを取得できません。再試行中…',
          'Agent実行エリア',
        ],
      };
      const main = screen.getByRole('main');
      const banner = await screen.findByText(messages['zh-CN'][status === 403 ? 0 : 1]);
      const snapshotCalls = () =>
        fetchSnapshot.mock.calls.filter((call) => String(call[0]).includes('/snapshot')).length;
      const requestCount = snapshotCalls();
      expect(requestCount).toBe(1);
      for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByRole('main', { name: messages[locale][2] })).toBe(main);
        expect(screen.getByText(messages[locale][status === 403 ? 0 : 1])).toBe(banner);
        expect(snapshotCalls()).toBe(requestCount);
      }
    },
  );
});
