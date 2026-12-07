import { describe, it, expect, vi, afterEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import { act, cleanup, render as renderBase, screen, fireEvent, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { serverLoginResources } from '../../../src/shared/i18n/server-login-copy';
import ServerLoginPage from './ServerLoginPage';

const render = (ui: ReactElement) => renderBase(<MemoryRouter>{ui}</MemoryRouter>);
const locales = ['zh-CN', 'en', 'zh-HK', 'ja'] as const;
type Locale = (typeof locales)[number];
interface SyntheticSession {
  id: string;
  purpose: 'x' | 'claude';
  expiresAt: string;
  viewerUrl: string;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function response(session: SyntheticSession | null, ok = true) {
  return { ok, json: async () => ({ session }) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('server sign-in', () => {
  it('keeps the terminal controller mounted through missing and replaced Host session records until explicit reopen', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const terminal = {
      id: 'terminal1',
      purpose: 'terminal',
      expiresAt: null,
      viewerUrl: '/api/server-login/terminal/',
    };
    let sessions = [terminal];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ session: sessions[0] ?? null, sessions }) })),
    );
    render(<ServerLoginPage />);
    await waitFor(() => expect(screen.getByTitle('服务器远程会话')).toHaveAttribute('src', terminal.viewerUrl));
    const original = screen.getByTitle('服务器远程会话');
    sessions = [];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByTitle('服务器远程会话')).toBe(original);
    sessions = [{ ...terminal, id: 'host-reattached' }];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByTitle('服务器远程会话')).toBe(original);
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }));
    expect(screen.getByTitle('服务器远程会话')).not.toBe(original);
  });
  it('places daily browser and terminal first and switches existing tools without restarting them', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const browser = {
      id: 'browser1',
      purpose: 'browser',
      expiresAt: null,
      viewerUrl: '/api/server-login/view/browser1/vnc.html',
    };
    const terminal = {
      id: 'terminal1',
      purpose: 'terminal',
      expiresAt: null,
      viewerUrl: '/api/server-login/terminal/',
    };
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({ session: browser, sessions: [browser, terminal] }),
    }));
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<ServerLoginPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: '打开浏览器' })).toBeEnabled());
    expect(
      screen
        .getAllByRole('button')
        .slice(0, 2)
        .map((b) => b.textContent),
    ).toEqual(['打开浏览器', '打开终端']);
    const buttons = screen.getAllByRole('button').slice(0, 6);
    expect(buttons.map((b) => b.textContent)).toEqual([
      '打开浏览器',
      '打开终端',
      '登录 X',
      '授权 Pinejay 使用 Claude',
      '登录服务器 Claude Code',
      '设置服务器长期令牌',
    ]);
    expect(new Set(buttons.map((b) => b.parentElement)).size).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }));
    expect(screen.getByTitle('服务器远程会话')).toHaveAttribute('src', terminal.viewerUrl);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByTitle('服务器远程会话')).toHaveAttribute('src', terminal.viewerUrl);
    fireEvent.click(screen.getByRole('button', { name: '打开浏览器' }));
    expect(screen.getByTitle('服务器远程会话')).toHaveAttribute('src', browser.viewerUrl);
    expect(screen.getByRole('button', { name: '结束浏览器' })).toBeVisible();
    const row = container.querySelector('[data-server-login-row]')!;
    expect(row).not.toHaveClass('flex-wrap');
    for (const button of buttons) expect(row).toContainElement(button);
    expect(row).toContainElement(screen.getByRole('button', { name: '结束浏览器' }));
    expect(row).toContainElement(screen.getByRole('link', { name: '单独打开' }));
    expect(screen.getByRole('button', { name: '打开浏览器' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '打开浏览器' })).not.toHaveClass('bg-surface', 'border-border-strong');
    const open = screen.getByRole('button', { name: '打开浏览器' });
    expect(open).toHaveClass('shadow-[inset_0_-2px_0_var(--accent)]', 'font-semibold', 'text-text', 'rounded-none');
    expect(open.className).not.toMatch(/(^|\s)bg-\[/);
    expect(screen.getByRole('button', { name: '打开终端' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '打开终端' })).not.toHaveClass('shadow-[inset_0_-2px_0_var(--accent)]');
    expect(container.querySelector('header p')).toBeNull();
    expect(fetch.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true);
  });
  it('keeps ordinary-account Claude Code sign-in separate from Host Claude authorization', async () => {
    let session: unknown = null;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST')
        session = {
          id: 'cli-login',
          purpose: 'claude-code',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          viewerUrl: '/api/server-login/view/cli-login/vnc.html',
        };
      return { ok: true, json: async () => ({ session }) };
    });
    vi.stubGlobal('fetch', fetch);
    render(<ServerLoginPage />);
    const button = await screen.findByRole('button', { name: '登录服务器 Claude Code' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fireEvent.click(button);
    expect(await screen.findByTitle('服务器远程会话')).toHaveAttribute(
      'src',
      '/api/server-login/view/cli-login/vnc.html',
    );
    expect(fetch).toHaveBeenCalledWith(
      '/api/server-login/start/claude-code',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(screen.queryByRole('button', { name: '保存 X 登录' })).toBeNull();
  });
  it('starts the long-lived token mode explicitly', async () => {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ session: null }) }));
    vi.stubGlobal('fetch', fetch);
    render(<ServerLoginPage />);
    const button = await screen.findByRole('button', { name: '设置服务器长期令牌' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/server-login/start/claude-code-token',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });
  it('reports the actual noVNC connection instead of the iframe load event', async () => {
    const session = { id: 'browser', purpose: 'browser', viewerUrl: '/api/server-login/view/browser/vnc.html' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ session, sessions: [session] }) })),
    );
    render(<ServerLoginPage />);
    const frame = (await screen.findByTitle('服务器远程会话')) as HTMLIFrameElement;
    frame.contentDocument!.appendChild(frame.contentDocument!.createElement('html'));
    fireEvent.load(frame);
    expect(screen.queryByText('已连接')).toBeNull();
    const root = frame.contentDocument!.documentElement;
    await act(async () => {
      root.className = 'noVNC_connected';
    });
    expect(await screen.findByText('已连接')).toBeVisible();
    await act(async () => {
      root.className = '';
    });
    expect(screen.queryByText('已连接')).toBeNull();
    await act(async () => {
      root.className = 'noVNC_reconnecting';
    });
    expect(screen.queryByText('已连接')).toBeNull();
    await act(async () => {
      root.className = 'noVNC_connected';
    });
    expect(await screen.findByText('已连接')).toBeVisible();
  });
  it('opens a window only after a click and closes it after successful X save', async () => {
    let session: unknown = null;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        session = url.endsWith('/start/x')
          ? {
              id: 'session1',
              purpose: 'x',
              expiresAt: new Date(Date.now() + 60000).toISOString(),
              viewerUrl: '/api/server-login/view/session1/vnc.html',
            }
          : null;
      }
      return { ok: true, json: async () => ({ session }) };
    });
    vi.stubGlobal('fetch', fetch);
    render(<ServerLoginPage />);
    const start = await screen.findByRole('button', { name: '登录 X' });
    await waitFor(() => expect(start).not.toBeDisabled());
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fireEvent.click(start);
    expect(await screen.findByTitle('服务器远程会话')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存 X 登录' }));
    expect(await screen.findByText('登录已保存，可以继续原任务。')).toBeTruthy();
    expect(screen.queryByTitle('服务器远程会话')).toBeNull();
  });
  it('extends a temporary window by 30 minutes and disables the button with a reason at the limit', async () => {
    let session: Record<string, unknown> = {
      id: 'session1',
      purpose: 'x',
      expiresAt: new Date(Date.now() + 4 * 60000).toISOString(),
      canExtend: true,
      viewerUrl: '/api/server-login/view/session1/vnc.html',
    };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/extend/session1'))
        session = { ...session, expiresAt: new Date(Date.now() + 120 * 60000).toISOString(), canExtend: false };
      return { ok: true, json: async () => ({ session, sessions: [session] }) };
    });
    vi.stubGlobal('fetch', fetch);
    render(<ServerLoginPage />);
    const extend = await screen.findByRole('button', { name: '延长 30 分钟' });
    await waitFor(() => expect(extend).toBeEnabled());
    expect(screen.queryByText('已达最长 2 小时，不能再延长。')).toBeNull();
    fireEvent.click(extend);
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        '/api/server-login/extend/session1',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(await screen.findByText('已达最长 2 小时，不能再延长。')).toBeVisible();
    expect(screen.getByRole('button', { name: '延长 30 分钟' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '延长 30 分钟' })).toHaveAccessibleDescription(
      '已达最长 2 小时，不能再延长。',
    );
  });
  it.each(['claude-code', 'claude-code-token'])(
    'offers no extension for %s, whose service limit is fixed',
    async (purpose) => {
      const session = {
        id: 'cli-login',
        purpose,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        canExtend: false,
        viewerUrl: '/api/server-login/view/cli-login/vnc.html',
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, json: async () => ({ session, sessions: [session] }) })),
      );
      render(<ServerLoginPage />);
      expect(await screen.findByText(/剩余/)).toBeVisible();
      expect(screen.queryByRole('button', { name: '延长 30 分钟' })).toBeNull();
      expect(screen.queryByText('已达最长 2 小时，不能再延长。')).toBeNull();
    },
  );
  it('names the signed-in X account in the save prompt and falls back to the plain prompt without one', async () => {
    let session: Record<string, unknown> = {
      id: 'session1',
      purpose: 'x',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      canExtend: true,
      account: '@synthetic_owner',
      viewerUrl: '/api/server-login/view/session1/vnc.html',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ session, sessions: [session] }) })),
    );
    render(<ServerLoginPage />);
    expect(await screen.findByText('已在终端登录 X 账号 @synthetic_owner')).toBeVisible();
    expect(screen.queryByText('在终端完成 X 登录后，保存登录供系统使用。')).toBeNull();
    cleanup();
    session = { ...session, account: undefined };
    render(<ServerLoginPage />);
    expect(await screen.findByText('在终端完成 X 登录后，保存登录供系统使用。')).toBeVisible();
    expect(screen.queryByText(/@/)).toBeNull();
  });
  it('opens a persistent terminal only on explicit click and ends it explicitly', async () => {
    let session: unknown = null;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST')
        session = url.endsWith('/start/terminal')
          ? {
              id: 'terminal1',
              purpose: 'terminal',
              expiresAt: null,
              viewerUrl: '/api/server-login/terminal/',
            }
          : null;
      return { ok: true, json: async () => ({ session }) };
    });
    vi.stubGlobal('fetch', fetch);
    render(<ServerLoginPage />);
    const start = await screen.findByRole('button', { name: '打开终端' });
    await waitFor(() => expect(start).not.toBeDisabled());
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    fireEvent.click(start);
    expect(await screen.findByTitle('服务器远程会话')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存 X 登录' })).toBeNull();
    expect(screen.getByRole('button', { name: '登录服务器 Claude Code' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '登录 X' })).toBeEnabled();
    expect(screen.queryByText('结束终端会停止其中的任务。')).toBeNull();
    expect(screen.getByRole('button', { name: '打开终端' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText(/剩余.*分钟/)).toBeNull();
    const postsBeforeEnd = fetch.mock.calls.filter(([, init]) => init?.method === 'POST').length;
    fireEvent.click(screen.getByRole('button', { name: '结束终端' }));
    expect(screen.getByText('结束终端会停止其中的任务。')).toBeVisible();
    expect(screen.getByRole('button', { name: '取消' })).toHaveFocus();
    expect(screen.getByRole('button', { name: '确认结束' })).toHaveAccessibleDescription('结束终端会停止其中的任务。');
    fireEvent.keyDown(screen.getByRole('button', { name: '取消' }), { key: 'Escape' });
    expect(screen.getByRole('button', { name: '结束终端' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: '结束终端' }));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(postsBeforeEnd);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText('结束终端会停止其中的任务。')).toBeNull();
    expect(screen.getByRole('button', { name: '结束终端' })).toHaveFocus();
    expect(screen.getByTitle('服务器远程会话')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '结束终端' }));
    fireEvent.click(screen.getByRole('button', { name: '确认结束' }));
    await waitFor(() => expect(screen.queryByTitle('服务器远程会话')).toBeNull());
    expect(fetch).toHaveBeenCalledWith('/api/server-login/stop/terminal1', expect.objectContaining({ method: 'POST' }));
  });

  it('shows the terminal as connected only after the controller reports it, not on iframe load', async () => {
    const terminal = {
      id: 'terminal1',
      purpose: 'terminal',
      expiresAt: null,
      viewerUrl: '/api/server-login/terminal/',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ session: terminal, sessions: [terminal] }) })),
    );
    render(<ServerLoginPage />);
    const frame = (await screen.findByTitle('服务器远程会话')) as HTMLIFrameElement;
    expect(frame.className).toContain('bg-[#101214]');
    fireEvent.load(frame);
    expect(screen.getByText('正在连接…')).toBeTruthy();
    expect(screen.queryByText('已连接')).toBeNull();
    const send = (
      state: string,
      source: MessageEventSource | null = frame.contentWindow,
      origin = window.location.origin,
    ) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', { data: { type: 'terminal-connection', state }, origin, source }),
        );
      });
    await send('connected', frame.contentWindow, 'https://evil.test');
    await send('connected', window);
    expect(screen.queryByText('已连接')).toBeNull();
    await send('connected');
    expect(screen.getByText('已连接')).toBeTruthy();
    await send('reconnecting');
    expect(screen.getByText('连接中断，正在重连…')).toBeTruthy();
    await send('stopped');
    expect(screen.getByText('未连接')).toBeTruthy();
  });

  it('redraws loading, empty, busy, active, failed and saved states in four languages on one mount', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const engine = i18next.createInstance();
    await engine.init({ resources: serverLoginResources, lng: 'zh-CN', fallbackLng: false });
    const firstLoad = deferred<ReturnType<typeof response>>();
    let pending = deferred<ReturnType<typeof response>>();
    let current: SyntheticSession | null = null;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return pending.promise;
      if (fetch.mock.calls.length === 1) return firstLoad.promise;
      return response(current);
    });
    vi.stubGlobal('fetch', fetch);
    const { container } = render(
      <I18nextProvider i18n={engine}>
        <ServerLoginPage />
      </I18nextProvider>,
    );
    const pageStatus = () => container.querySelector('[data-server-login-row] [role="status"]');
    const requests = () => fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET']);
    const posts = () => requests().filter(([, method]) => method === 'POST');
    const copy = (locale: Locale) => serverLoginResources[locale].translation.serverLogin;
    const cycle = async (check: (locale: Locale) => void) => {
      const before = requests();
      for (const locale of locales) {
        await act(async () => {
          await engine.changeLanguage(locale);
        });
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(copy(locale).title);
        expect(container.querySelector('header p')).toBeNull();
        expect(screen.getByRole('button', { name: copy(locale).browser })).toBeVisible();
        check(locale);
        expect(requests()).toEqual(before);
      }
    };
    const empty = (locale: Locale) => {
      expect(screen.getByRole('heading', { level: 2, name: copy(locale).empty })).toBeVisible();
      expect(screen.getByText(copy(locale).help)).toBeVisible();
      expect(screen.getByRole('button', { name: copy(locale).x })).toHaveAttribute(
        'title',
        expect.stringContaining(copy(locale).lifetime),
      );
      expect(container.querySelector('iframe')).toBeNull();
    };
    const state = (locale: Locale, key: 'loading' | 'busy' | 'saved' | 'failed') => {
      if (key === 'failed') {
        expect(screen.getByRole('alert')).toHaveTextContent(copy(locale).failed);
        expect(pageStatus()).toBeEmptyDOMElement();
        return;
      }
      expect(pageStatus()).toHaveTextContent(copy(locale)[key]);
    };
    await cycle((locale) => {
      state(locale, 'loading');
      empty(locale);
      expect(screen.getByRole('button', { name: copy(locale).x })).toBeDisabled();
    });
    expect(posts()).toEqual([]);
    await act(async () => {
      firstLoad.resolve(response(null));
    });
    await cycle((locale) => {
      empty(locale);
      expect(pageStatus()).toBeEmptyDOMElement();
      expect(screen.getByRole('button', { name: copy(locale).x })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole('button', { name: copy('ja').x }));
    await cycle((locale) => {
      state(locale, 'busy');
      empty(locale);
      expect(screen.getByRole('button', { name: copy(locale).claude })).toBeDisabled();
    });
    current = {
      id: 'synthetic-x',
      purpose: 'x',
      expiresAt: '2026-01-01T00:30:00Z',
      viewerUrl: '/api/server-login/view/synthetic-x/vnc.html?autoconnect=true',
    };
    await act(async () => {
      pending.resolve(response(current));
    });
    const xFrame = container.querySelector('iframe')!;
    const xLink = container.querySelector('a[target="_blank"]')!;
    const active = (locale: Locale, frame: HTMLIFrameElement, session: SyntheticSession) => {
      expect(container.querySelector('iframe')).toBe(frame);
      expect(frame).toHaveAttribute('title', copy(locale).viewer);
      expect(frame).toHaveAttribute('src', session.viewerUrl);
      expect(screen.getByRole('link', { name: copy(locale).open })).toHaveAttribute('href', session.viewerUrl);
      expect(container.querySelector('a[target="_blank"]')).toHaveAttribute('target', '_blank');
      expect(screen.getByText(copy(locale).remaining.replace('{{minutes}}', '30'))).toBeVisible();
    };
    await cycle((locale) => {
      active(locale, xFrame, current!);
      expect(container.querySelector('a[target="_blank"]')).toBe(xLink);
      expect(screen.getByRole('button', { name: copy(locale).save })).toBeEnabled();
    });

    pending = deferred();
    fireEvent.click(screen.getByRole('button', { name: copy('ja').save }));
    await cycle((locale) => {
      state(locale, 'busy');
      active(locale, xFrame, current!);
      expect(screen.getByRole('button', { name: copy(locale).save })).toBeDisabled();
      expect(screen.getByRole('button', { name: copy(locale).close })).toBeDisabled();
    });
    await act(async () => {
      pending.resolve(response(current, false));
    });
    await cycle((locale) => {
      state(locale, 'failed');
      active(locale, xFrame, current!);
      expect(screen.getByRole('button', { name: copy(locale).save })).toBeEnabled();
    });

    pending = deferred();
    fireEvent.click(screen.getByRole('button', { name: copy('ja').save }));
    current = null;
    await act(async () => {
      pending.resolve(response(null));
    });
    await cycle((locale) => {
      state(locale, 'saved');
      empty(locale);
    });
    expect(xFrame.isConnected).toBe(false);

    pending = deferred();
    fireEvent.click(screen.getByRole('button', { name: copy('ja').claude }));
    current = {
      id: 'synthetic-claude',
      purpose: 'claude',
      expiresAt: '2026-01-01T00:30:00Z',
      viewerUrl: '/api/server-login/view/synthetic-claude/vnc.html?autoconnect=true',
    };
    await act(async () => {
      pending.resolve(response(current));
    });
    const claudeFrame = container.querySelector('iframe')!;
    await cycle((locale) => {
      active(locale, claudeFrame, current!);
      expect(screen.getAllByText(copy(locale).claude)).toHaveLength(1);
      expect(screen.getByRole('button', { name: copy(locale).claude })).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByRole('button', { name: copy(locale).save })).toBeNull();
    });
    pending = deferred();
    fireEvent.click(screen.getByRole('button', { name: copy('ja').close }));
    await cycle((locale) => {
      state(locale, 'busy');
      active(locale, claudeFrame, current!);
    });
    current = null;
    await act(async () => {
      pending.resolve(response(null));
    });
    await cycle(empty);
    expect(claudeFrame.isConnected).toBe(false);
    expect(posts()).toEqual([
      ['/api/server-login/start/x', 'POST'],
      ['/api/server-login/save-x/synthetic-x', 'POST'],
      ['/api/server-login/save-x/synthetic-x', 'POST'],
      ['/api/server-login/start/claude', 'POST'],
      ['/api/server-login/stop/synthetic-claude', 'POST'],
    ]);
    expect(requests().filter(([, method]) => method === 'GET')).toHaveLength(6);
  });
  it('says the local entry cannot sign in to servers, in four languages, and offers no controls or retries', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const engine = i18next.createInstance();
    await engine.init({ resources: serverLoginResources, lng: 'zh-CN', fallbackLng: false });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'login_public_required' }), { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    render(
      <I18nextProvider i18n={engine}>
        <ServerLoginPage />
      </I18nextProvider>,
    );
    for (const locale of locales) {
      await act(async () => {
        await engine.changeLanguage(locale);
      });
      const copy = serverLoginResources[locale].translation.serverLogin;
      expect(await screen.findByText(copy.publicOnly)).toBeVisible();
      expect(screen.queryByText(copy.failed)).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByTitle(copy.viewer)).toBeNull();
    }
    expect(document.querySelector('[data-notice="neutral"]')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
