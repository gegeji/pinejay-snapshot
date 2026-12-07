import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import i18next, { type i18n } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { passkeysResources } from '../../../src/shared/i18n/passkeys-copy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

import type { UseSession } from '../hooks/useSession';
import { webI18n } from '../i18n';
import { PasskeyError } from '../lib/passkeys';
import { ApiError } from '../lib/apiError';

let fakeSession: UseSession;
vi.mock('../lib/session-context', () => ({ useSessionContext: () => fakeSession }));

const sdkAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => sdkAuthentication(...args),
  startRegistration: vi.fn(),
}));
const loginWithPasskey = vi.fn(async (_input?: { credentialId?: string }) => 'cred-1');
vi.mock('../lib/passkeys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/passkeys')>()),
  loginWithPasskey: (input?: { credentialId?: string }) => loginWithPasskey(input),
}));

const { default: LoginPage } = await import('./LoginPage');

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36';

let userAgent: { mockRestore(): void } | null = null;

function openInTelegram(ua: string) {
  Object.assign(window, { TelegramWebviewProxy: { postEvent: () => {} } });
  userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(ua);
}

/** jsdom's `location.replace` cannot be spied on; stand in for the one call the widget branch makes. */
function stubLocationReplace() {
  const replace = vi.fn();
  vi.stubGlobal('location', { origin: window.location.origin, href: window.location.href, replace });
  return replace;
}

function baseSession(over: Partial<UseSession> = {}): UseSession {
  return {
    loading: false,
    configured: true,
    authenticated: false,
    error: null,
    refresh: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    ...over,
  };
}

function renderLogin(entry: string | { pathname: string; state: unknown } = '/login', engine?: i18n) {
  const tree = (
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/" element={<div>APP HOME</div>} />
        <Route path="/usage" element={<div>USAGE PAGE</div>} />
      </Routes>
    </MemoryRouter>
  );
  return render(engine ? <I18nextProvider i18n={engine}>{tree}</I18nextProvider> : tree);
}

beforeEach(() => window.localStorage.setItem('nanoclaw-passkey-default', 'cred-1'));

afterEach(async () => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  delete (window as { TelegramWebviewProxy?: unknown }).TelegramWebviewProxy;
  delete (navigator as { clipboard?: unknown }).clipboard;
  userAgent?.mockRestore();
  userAgent = null;
  loginWithPasskey.mockImplementation(async () => 'cred-1');
  await act(() => webI18n.changeLanguage('zh-CN'));
});

describe('LoginPage', () => {
  it('renders the enrollment guide (not the sign-in button) with no passkey registered — fail-closed', () => {
    fakeSession = baseSession({ configured: false });
    renderLogin();
    expect(screen.getByText(/还没有登记任何 Passkey/)).toBeInTheDocument();
    expect(screen.getByText(/dashboard-passkey\.ts enroll/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers the language selector before sign-in and switches the card in place', async () => {
    fakeSession = baseSession();
    renderLogin();
    fireEvent.change(screen.getByRole('combobox', { name: '界面语言：简体中文' }), { target: { value: 'en' } });
    expect(await screen.findByRole('heading', { name: 'Sign in to Pinejay' })).toBeInTheDocument();
    expect(loginWithPasskey).not.toHaveBeenCalled();
  });

  it('never asks for a password in either state', () => {
    for (const configured of [false, true]) {
      fakeSession = baseSession({ configured });
      const { unmount } = renderLogin();
      expect(screen.getByRole('heading', { name: '登录 Pinejay' })).toBeInTheDocument();
      expect(document.querySelector('input[type="password"]')).toBeNull();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('runs the passkey ceremony and re-probes the session on success', async () => {
    const refresh = vi.fn(async () => {});
    fakeSession = baseSession({ refresh });
    renderLogin();

    fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));

    await waitFor(() => expect(loginWithPasskey).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('separates a failed verification from rate limiting, and translates both', async () => {
    fakeSession = baseSession();
    loginWithPasskey.mockRejectedValueOnce(new PasskeyError('invalid_passkey'));
    renderLogin();

    fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/验证未通过/);
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByRole('alert')).toHaveTextContent(/Passkey verification failed/);
    await act(() => webI18n.changeLanguage('zh-CN'));

    loginWithPasskey.mockRejectedValueOnce(new PasskeyError('rate_limited'));
    fireEvent.click(screen.getByRole('button', { name: /重试/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/请求过于频繁/);
  });

  it('rejects arbitrary internal error detail across language changes', async () => {
    const raw = 'unknown {{error}} <code>';
    fakeSession = baseSession();
    loginWithPasskey.mockRejectedValueOnce(new PasskeyError('unknown', raw));
    renderLogin();

    fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));
    expect(await screen.findByRole('alert')).not.toHaveTextContent(raw);
    expect(screen.getByRole('alert')).toHaveTextContent('无法完成 Passkey 登录');
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByRole('alert')).not.toHaveTextContent(raw);
    expect(screen.getByRole('alert')).toHaveTextContent('Passkey sign-in could not be completed');
    expect(screen.getByRole('alert').querySelector('code')).toBeNull();
  });

  it('says a prompt-less rejection may be the browser, not the user, instead of "cancelled"', async () => {
    fakeSession = baseSession();
    loginWithPasskey.mockRejectedValueOnce(new PasskeyError('cancelled'));
    renderLogin();

    fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/验证未完成/);
    expect(alert).toHaveTextContent(/可能未显示验证提示/);
    expect(alert).not.toHaveTextContent(/已取消/);
  });

  it('inside Telegram on iOS, offers Safari with the return target instead of a passkey prompt', async () => {
    fakeSession = baseSession();
    openInTelegram(IPHONE_UA);
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderLogin('/login?next=%2Fwidget%2Fabc');

    expect(screen.getByRole('alert')).toHaveTextContent(/Telegram 内置浏览器不能使用 Passkey/);
    expect(screen.queryByRole('button', { name: /使用 Passkey 登录/ })).not.toBeInTheDocument();
    const href = `${window.location.origin}/runtime/login?next=%2Fwidget%2Fabc`;
    expect(screen.getByRole('link', { name: '在 Safari 中打开' })).toHaveAttribute('href', `x-safari-${href}`);

    fireEvent.click(screen.getByRole('button', { name: '复制链接' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(href));
    expect(await screen.findByRole('button', { name: /已复制/ })).toBeInTheDocument();
    expect(loginWithPasskey).not.toHaveBeenCalled();
  });

  it('inside Telegram, spells out a panel route the in-app guard kept only in history state', () => {
    fakeSession = baseSession();
    openInTelegram(IPHONE_UA);
    render(
      <MemoryRouter initialEntries={[{ pathname: '/login', state: { from: '/problems?issue=ops-1' } }]}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: '在 Safari 中打开' })).toHaveAttribute(
      'href',
      `x-safari-${window.location.origin}/runtime/login?next=%2Fruntime%2Fproblems%3Fissue%3Dops-1`,
    );
  });

  it('inside Telegram off iOS, offers only the link, since no Safari hand-off exists there', () => {
    fakeSession = baseSession();
    openInTelegram(ANDROID_UA);
    renderLogin();

    expect(screen.getByRole('alert')).toHaveTextContent(/Chrome/);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制链接' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /使用 Passkey 登录/ })).not.toBeInTheDocument();
  });

  it('redirects to the app when already authenticated', () => {
    fakeSession = baseSession({ authenticated: true });
    renderLogin();
    expect(screen.getByText('APP HOME')).toBeInTheDocument();
  });

  it('returns to the page the public listener redirected from', () => {
    fakeSession = baseSession({ authenticated: true });
    renderLogin('/login?next=%2Fruntime%2Fusage');
    expect(screen.getByText('USAGE PAGE')).toBeInTheDocument();
  });

  it('returns to a widget page with a full navigation', () => {
    fakeSession = baseSession({ authenticated: true });
    const replace = stubLocationReplace();
    renderLogin('/login?next=%2Fwidget%2Fabc%3Fx%3D1');
    expect(replace).toHaveBeenCalledWith('/widget/abc?x=1');
  });

  const OFF_SITE_NEXT = [
    '%2F%2Fevil.example',
    '%2F%5Cevil.example',
    '/%5Cevil.example',
    '%5C%5Cevil.example',
    '%2F%09%2Fevil.example',
    '%2F%0A%2Fevil.example',
    'https%3A%2F%2Fevil.example',
    '%2F.%2F%2Fevil.example',
    '%2F%252e%2F%2Fevil.example',
    '%2Fwidget%2F..%2F%2Fevil.example%3Fx%3D1',
    '%2Fruntime%2F..%2F%2Fevil.example',
    '%2Fruntime%2F%2Fevil.example',
  ];

  it.each(OFF_SITE_NEXT)('stays on the site for next=%s', (next) => {
    fakeSession = baseSession({ authenticated: true });
    const replace = stubLocationReplace();
    renderLogin(`/login?next=${next}`);
    expect(screen.getByText('APP HOME')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(OFF_SITE_NEXT)('hands off to Safari without next=%s', (next) => {
    fakeSession = baseSession();
    openInTelegram(IPHONE_UA);
    renderLogin(`/login?next=${next}`);
    expect(screen.getByRole('link', { name: '在 Safari 中打开' })).toHaveAttribute(
      'href',
      `x-safari-${window.location.origin}/runtime/login`,
    );
  });

  it('returns to the panel route the in-app guard sent us from', () => {
    fakeSession = baseSession({ authenticated: true });
    renderLogin({ pathname: '/login', state: { from: '/usage' } });
    expect(screen.getByText('USAGE PAGE')).toBeInTheDocument();
  });

  const OFF_SITE_FROM = ['//evil.example', '/\\evil.example', '/\t/evil.example', '/.//evil.example', '/usage//x'];

  it.each(OFF_SITE_FROM)('goes home for a guard target of %j', (from) => {
    fakeSession = baseSession({ authenticated: true });
    const replace = stubLocationReplace();
    renderLogin({ pathname: '/login', state: { from } });
    expect(screen.getByText('APP HOME')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(OFF_SITE_FROM)('hands off to Safari without a guard target of %j', (from) => {
    fakeSession = baseSession();
    openInTelegram(IPHONE_UA);
    renderLogin({ pathname: '/login', state: { from } });
    expect(screen.getByRole('link', { name: '在 Safari 中打开' })).toHaveAttribute(
      'href',
      `x-safari-${window.location.origin}/runtime/login`,
    );
  });

  it('keeps a percent-encoded backslash as a same-site path', () => {
    fakeSession = baseSession();
    openInTelegram(IPHONE_UA);
    renderLogin('/login?next=%2F%255Cevil.example');
    expect(screen.getByRole('link', { name: '在 Safari 中打开' })).toHaveAttribute(
      'href',
      `x-safari-${window.location.origin}/runtime/login?next=%2F%255Cevil.example`,
    );
  });
});

async function passkeysEngine() {
  const engine = i18next.createInstance();
  await engine.init({
    resources: Object.fromEntries(
      Object.entries(passkeysResources).map(([locale, bundle]) => [
        locale,
        {
          translation: {
            ...bundle.translation,
            ...productErrorResources[locale as keyof typeof productErrorResources].translation,
          },
        },
      ]),
    ),
    lng: 'zh-CN',
    fallbackLng: false,
    interpolation: { escapeValue: false },
  });
  return engine;
}

describe('LoginPage mounted four-language states', () => {
  it.each([
    ['invalid_passkey', 'productError.passkeyVerificationFailed', null],
    ['rate_limited', 'productError.passkeyRateLimited', null],
    ['cancelled', 'productError.passkeyIncomplete', null],
    ['not_configured', 'productError.passkeyNotConfigured', null],
    ['unknown', 'productError.passkeyLoginFailed', null],
  ] as const)(
    'redraws an existing %s failure without another ceremony or session refresh',
    async (code, title, detail) => {
      fakeSession = baseSession();
      loginWithPasskey.mockRejectedValueOnce(new PasskeyError(code, 'Demo diagnostic'));
      const engine = await passkeysEngine();
      renderLogin('/login', engine);
      fireEvent.click(
        screen.getByRole('button', { name: passkeysResources['zh-CN'].translation.passkeys.login.submit }),
      );
      await screen.findByRole('alert');
      for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
        await act(() => engine.changeLanguage(locale));
        const copy = passkeysResources[locale].translation.passkeys;
        expect(screen.getByRole('heading')).toHaveTextContent(copy.login.title);
        expect(screen.getByRole('alert')).toHaveTextContent(engine.t(title, { error: 'Demo diagnostic' }));
        if (detail) expect(screen.getByRole('alert')).toHaveTextContent(engine.t(detail));
        expect(screen.getByRole('button', { name: copy.choice.useOther })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: copy.login.retry })).toBeInTheDocument();
        expect(loginWithPasskey).toHaveBeenCalledTimes(1);
        expect(fakeSession.refresh).not.toHaveBeenCalled();
      }
    },
  );

  it('redraws the unconfigured guide with the exact command and makes no authentication request', async () => {
    fakeSession = baseSession({ configured: false });
    const engine = await passkeysEngine();
    renderLogin('/login', engine);
    const command = screen.getByText('pnpm exec tsx scripts/dashboard-passkey.ts enroll');
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = passkeysResources[locale].translation.passkeys.login;
      expect(screen.getByText(copy.setupIntro)).toBeInTheDocument();
      expect(screen.getByText(copy.setupOutro)).toBeInTheDocument();
      expect(command).toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(loginWithPasskey).not.toHaveBeenCalled();
      expect(fakeSession.refresh).not.toHaveBeenCalled();
    }
  });
});

describe('LoginPage session and source presentation', () => {
  it('shows a session read failure instead of confirmed unconfigured setup, and redraws logout failure without probing', async () => {
    fakeSession = baseSession({
      configured: false,
      error: productFailure('auth_session_check_failed', {}),
      logoutFailure: productFailure('auth_logout_failed', {}),
    });
    const engine = await passkeysEngine();
    renderLogin('/login', engine);
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByText(engine.t('productError.authSessionCheckFailed'))).toBeInTheDocument();
      expect(screen.getByText(engine.t('productError.authLogoutFailed'))).toBeInTheDocument();
      expect(screen.queryByText(/dashboard-passkey\.ts enroll/)).not.toBeInTheDocument();
      expect(fakeSession.refresh).not.toHaveBeenCalled();
    }
    fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.retryRead') }));
    expect(fakeSession.refresh).toHaveBeenCalledTimes(1);
    expect(loginWithPasskey).not.toHaveBeenCalled();
  });
  it.each([new Error('internal English SDK failure'), new Error('内部失败'), { message: 'unknown value' }])(
    'does not expose internal error text from %s',
    async (error) => {
      fakeSession = baseSession();
      loginWithPasskey.mockRejectedValueOnce(error);
      renderLogin();
      fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));
      expect(await screen.findByRole('alert')).toHaveTextContent('无法完成 Passkey 登录');
      expect(document.body.textContent).not.toContain(error instanceof Error ? error.message : error.message);
      expect(document.querySelector('details')).toBeNull();
    },
  );
  it('keeps a busy ceremony mounted while switching all four languages', async () => {
    let complete!: () => void;
    loginWithPasskey.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          complete = () => resolve('cred-1');
        }),
    );
    fakeSession = baseSession();
    const engine = await passkeysEngine();
    renderLogin('/login', engine);
    fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.login.submit') }));
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('button', { name: engine.t('passkeys.login.submitting') })).toBeDisabled();
      expect(loginWithPasskey).toHaveBeenCalledTimes(1);
    }
    await act(async () => complete());
    expect(fakeSession.refresh).toHaveBeenCalledTimes(1);
  });
});

it('redraws actual SDK diagnostics as escaped text with a translated source label', async () => {
  fakeSession = baseSession();
  const actual = await vi.importActual<typeof import('../lib/passkeys')>('../lib/passkeys');
  loginWithPasskey.mockImplementationOnce(actual.loginWithPasskey);
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ challenge: 'demo' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const raw = 'Demo SDK <code>日本語</code> {{status}}';
  sdkAuthentication.mockRejectedValueOnce(new Error(raw));
  const engine = await passkeysEngine();
  renderLogin('/login', engine);
  fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.login.submit') }));
  await screen.findByText(raw);
  for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
    await act(() => engine.changeLanguage(locale));
    expect(screen.getByText(engine.t('passkeys.sdkDiagnostic'))).toBeInTheDocument();
    expect(screen.getByText(raw)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(engine.t('productError.passkeySdkFailed'));
    expect(document.querySelector('details code')).toBeNull();
    expect(sdkAuthentication).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fakeSession.refresh).not.toHaveBeenCalled();
  }
});

it('offers a status read for a retained logout failure independently of signing in', async () => {
  fakeSession = baseSession({ logoutFailure: productFailure('auth_logout_failed', {}) });
  const engine = await passkeysEngine();
  renderLogin('/login', engine);
  fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.retryRead') }));
  expect(fakeSession.refresh).toHaveBeenCalledTimes(1);
  expect(loginWithPasskey).not.toHaveBeenCalled();
});

describe('LoginPage with authenticator and recovery codes', () => {
  const METHODS = { passkey: true, totp: true, recovery: true };

  function stubFetch(handler: (path: string, init?: RequestInit) => Response) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      handler(typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url, init),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('asks this browser to pick a passkey once when none is remembered, with the recovery form open', () => {
    window.localStorage.clear();
    fakeSession = baseSession({ methods: METHODS });
    renderLogin();
    expect(screen.getByText(/这个浏览器还没有选定 Passkey/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /选择已有 Passkey/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '改用其他 Passkey' })).not.toBeInTheDocument();
    expect(screen.getByText('验证器验证码')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '用备用码登录' })).toBeInTheDocument();
  });

  it('requests only the remembered passkey, and the full list only on the explicit action', async () => {
    fakeSession = baseSession({ methods: METHODS });
    renderLogin();
    fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));
    await waitFor(() => expect(loginWithPasskey).toHaveBeenCalledWith({ credentialId: 'cred-1' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '改用其他 Passkey' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '改用其他 Passkey' }));
    await waitFor(() => expect(loginWithPasskey).toHaveBeenLastCalledWith({ credentialId: undefined }));
    expect(screen.queryByRole('button', { name: '用备用码登录' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '使用备用码' })).toBeInTheDocument();
  });

  it('explains a remembered passkey the host refused as unknown, without falling back to the full list', async () => {
    fakeSession = baseSession({ methods: METHODS });
    loginWithPasskey.mockImplementationOnce(async () => {
      window.localStorage.removeItem('nanoclaw-passkey-default');
      throw new ApiError(401, productFailure('passkey_unknown_credential', {}));
    });
    renderLogin();
    fireEvent.click(screen.getByRole('button', { name: /使用 Passkey 登录/ }));
    expect(await screen.findByText('这个浏览器记住的 Passkey 已失效')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /选择已有 Passkey/ })).toBeInTheDocument();
    expect(loginWithPasskey).toHaveBeenCalledTimes(1);
    expect(fakeSession.refresh).not.toHaveBeenCalled();
  });

  it('signs in with an authenticator code without any WebAuthn call', async () => {
    fakeSession = baseSession({ methods: METHODS });
    const fetchMock = stubFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderLogin();
    fireEvent.change(screen.getByPlaceholderText('6 位数字'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: '用验证码登录' }));
    await waitFor(() => expect(fakeSession.refresh).toHaveBeenCalledTimes(1));
    const [path, init] = fetchMock.mock.calls[0];
    expect(String(path)).toContain('/api/auth/totp/login');
    expect(JSON.parse(String(init?.body))).toEqual({ code: '123456' });
    expect(loginWithPasskey).not.toHaveBeenCalled();
    expect(sdkAuthentication).not.toHaveBeenCalled();
  });

  it.each([
    ['auth_totp_invalid', 401, '验证码不正确或已用过', '等验证器显示下一个验证码后再试。'],
    ['auth_code_rate_limited', 429, '失败次数过多', '5 分钟内失败 5 次后暂停验证码和备用码登录，请稍后再试。'],
  ] as const)('shows %s with its next step and keeps the session untouched', async (code, status, title, detail) => {
    fakeSession = baseSession({ methods: METHODS });
    const failure = productFailure(code, {});
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: 'x', errorCode: failure.code, errorMessage: failure.message }), {
          status,
        }),
    );
    renderLogin();
    fireEvent.change(screen.getByPlaceholderText('6 位数字'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: '用验证码登录' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(title);
    expect(alert).toHaveTextContent(detail);
    expect(fakeSession.refresh).not.toHaveBeenCalled();
  });

  it('keeps code sign-in inside the Telegram in-app browser, where only the passkey path is blocked', () => {
    openInTelegram(IPHONE_UA);
    fakeSession = baseSession({ methods: METHODS });
    renderLogin();
    expect(screen.queryByRole('button', { name: /使用 Passkey 登录/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '用验证码登录' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '使用备用码' })).toBeInTheDocument();
  });

  it('offers only code sign-in when no passkey is registered', async () => {
    fakeSession = baseSession({ methods: { passkey: false, totp: false, recovery: true } });
    const fetchMock = stubFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    renderLogin();
    expect(screen.queryByRole('button', { name: /Passkey/ })).not.toBeInTheDocument();
    expect(screen.queryByText('验证器验证码')).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX'), {
      target: { value: '0000-1111-2222-3333-4444-5555-6666' },
    });
    fireEvent.click(screen.getByRole('button', { name: '用备用码登录' }));
    await waitFor(() => expect(fakeSession.refresh).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/auth/recovery/login');
  });
});
