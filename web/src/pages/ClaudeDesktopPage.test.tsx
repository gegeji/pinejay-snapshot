import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import ClaudeDesktopPage from './ClaudeDesktopPage';
import ServerLoginPage from './ServerLoginPage';

const session = { id: 'a'.repeat(48), purpose: 'claude-desktop', viewerUrl: '/api/server-login/view/desktop/vnc.html' };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function LocationState() {
  const { state } = useLocation();
  return <output data-testid="navigation-state">{JSON.stringify(state)}</output>;
}
function mount(state: unknown = null, path = '/server-login/claude-desktop') {
  return render(
    <StrictMode>
      <MemoryRouter initialEntries={[{ pathname: path, state }]}>
        <LocationState />
        <Routes>
          <Route path="/server-login/claude-desktop" element={<ClaudeDesktopPage />} />
          <Route path="/server-login" element={<ServerLoginPage />} />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
}
it('starts from the entry click once, consumes the intent, and returning never stops the app', async () => {
  const fetch = vi.fn(async (_url: string, options?: RequestInit) => ({
    ok: true,
    json: async () => ({
      session: options?.method === 'POST' ? session : null,
      sessions: options?.method === 'POST' ? [session] : [],
    }),
  }));
  vi.stubGlobal('fetch', fetch);
  mount(null, '/server-login');
  await waitFor(() => expect(screen.getByRole('button', { name: '打开终端' })).toBeEnabled());
  fireEvent.click(screen.getByRole('link', { name: 'Claude Desktop' }));
  await screen.findByTitle('Claude Desktop 远程画面');
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toEqual([
    ['/api/server-login/start/claude-desktop', expect.objectContaining({ method: 'POST' })],
  ]);
  expect(screen.getByTestId('navigation-state')).toHaveTextContent('null');
  fireEvent.click(screen.getByRole('link', { name: '服务器登录' }));
  await screen.findByRole('heading', { name: '服务器登录' });
  expect(fetch.mock.calls.some(([url]) => url.includes('/stop/'))).toBe(false);
});
it('direct visits only reconnect, iframe load is not connection success, and ending requires confirmation', async () => {
  let current: typeof session | null = session;
  const fetch = vi.fn(async (url: string) => {
    if (url.includes('/stop/')) current = null;
    return { ok: true, json: async () => ({ sessions: current ? [current] : [] }) };
  });
  vi.stubGlobal('fetch', fetch);
  const { unmount } = mount();
  const frame = (await screen.findByTitle('Claude Desktop 远程画面')) as HTMLIFrameElement;
  frame.contentDocument!.appendChild(frame.contentDocument!.createElement('html'));
  expect(fetch.mock.calls.every(([url]) => url === '/api/server-login')).toBe(true);
  fireEvent.load(frame);
  expect(screen.queryByText('已连接')).toBeNull();
  await act(async () => {
    frame.contentDocument!.documentElement.className = 'noVNC_connected';
  });
  expect(screen.getByText('已连接')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '结束应用' }));
  expect(screen.getByRole('button', { name: '取消' })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole('button', { name: '取消' }), { key: 'Escape' });
  expect(screen.queryByRole('button', { name: '确认结束' })).toBeNull();
  expect(fetch.mock.calls.some(([url]) => url.includes('/stop/'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '结束应用' }));
  fireEvent.click(screen.getByRole('button', { name: '确认结束' }));
  await screen.findByRole('button', { name: '重新打开' });
  expect(fetch.mock.calls.filter(([url]) => url.includes('/stop/'))).toHaveLength(1);
  unmount();
  mount();
  await screen.findByRole('button', { name: '重新打开' });
  expect(fetch.mock.calls.some(([url]) => url.includes('/start/'))).toBe(false);
});
it('offers a retry after a failed start and hides controls on the local entry', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'login_failed' }) })
    .mockResolvedValue({ ok: false, json: async () => ({ error: 'login_public_required' }) });
  vi.stubGlobal('fetch', fetch);
  mount({ startDesktop: true });
  const retry = await screen.findByRole('button', { name: '重试' });
  expect(screen.queryByText('应用已结束')).toBeNull();
  expect(screen.queryByRole('button', { name: '重新打开' })).toBeNull();
  fireEvent.click(retry);
  await screen.findByText('服务器登录只能通过公网入口使用，请用通行密钥登录后在那里打开此页。');
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  expect(screen.queryByRole('button', { name: '结束应用' })).toBeNull();
});
