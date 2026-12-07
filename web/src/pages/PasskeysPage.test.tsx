import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import i18next, { type i18n } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { passkeysResources } from '../../../src/shared/i18n/passkeys-copy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import type { UseSession } from '../hooks/useSession';
import { webI18n } from '../i18n';

let fakeSession: UseSession;
vi.mock('../lib/session-context', () => ({ useSessionContext: () => fakeSession }));

const apiFetch = vi.fn();
const FALLBACKS = { available: true, totp: { enabled: false, enabledAt: null }, recovery: { unused: 0 } };
const fallbackFetch = vi.fn(async (_path: string, _init?: RequestInit) => jsonResponse(200, FALLBACKS));
const FALLBACK_PATHS = [
  '/api/auth/fallbacks',
  '/api/auth/totp/setup',
  '/api/auth/totp/confirm',
  '/api/auth/recovery/regenerate',
];
vi.mock('../lib/apiFetch', () => ({
  apiFetch: (path: string, init?: RequestInit) =>
    FALLBACK_PATHS.includes(path) ? fallbackFetch(path, init) : apiFetch(path, init),
}));

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args),
  startRegistration: vi.fn(),
}));

const { default: PasskeysPage } = await import('./PasskeysPage');

const DEVICES = [
  { credentialId: 'cred-1', deviceLabel: 'MacBook Pro', createdAt: '2026-09-18T01:12:00.000Z', lastUsedAt: null },
  {
    credentialId: 'cred-2',
    deviceLabel: 'iPhone 15 Pro',
    createdAt: '2026-09-18T01:14:00.000Z',
    lastUsedAt: '2026-09-18T02:41:00.000Z',
  },
];

const soon = () => Math.floor(Date.now() / 1000) + 600;

function jsonResponse(
  status: number,
  body: unknown,
): {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  clone: () => unknown;
} {
  const res = { ok: status >= 200 && status < 300, status, json: async () => body, clone: () => res };
  return res;
}

function renderPage(provider?: string, engine?: i18n) {
  fakeSession = {
    loading: false,
    configured: true,
    authenticated: true,
    provider,
    error: null,
    refresh: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
  };
  const tree = (
    <MemoryRouter>
      <PasskeysPage />
    </MemoryRouter>
  );
  return render(engine ? <I18nextProvider i18n={engine}>{tree}</I18nextProvider> : tree);
}

afterEach(async () => {
  cleanup();
  vi.clearAllMocks();
  fallbackFetch.mockImplementation(async () => jsonResponse(200, FALLBACKS));
  window.localStorage.clear();
  await act(() => webI18n.changeLanguage('zh-CN'));
});

describe('PasskeysPage', () => {
  it('lists registered devices and marks one that has never signed in', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    renderPage();

    expect(await screen.findByText('MacBook Pro')).toBeInTheDocument();
    expect(screen.getByText('iPhone 15 Pro')).toBeInTheDocument();
    expect(screen.getByText('从未使用')).toBeInTheDocument();
  });

  it('reports that public access is not enabled when the host answers 409', async () => {
    apiFetch.mockResolvedValue(jsonResponse(409, { error: 'public_listener_not_configured' }));
    renderPage();

    expect(await screen.findByText(/没有启用公网访问/)).toBeInTheDocument();
    expect(screen.queryByText('MacBook Pro')).not.toBeInTheDocument();
  });

  it('confirms a removal in place, naming how many registered passkeys remain, before deleting', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]);
    expect(screen.getByText(/还剩 1 个已登记的 Passkey/)).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalledWith(
      '/api/auth/passkeys/cred-1',
      expect.objectContaining({ method: 'DELETE' }),
    );

    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/auth/passkeys/cred-1', expect.objectContaining({ method: 'DELETE' })),
    );
  });

  it('warns about removing the last registered passkey', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: [DEVICES[0]] }));
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByText(/是最后一个已登记的 Passkey/)).toBeInTheDocument();
    expect(screen.getByText(/只能在服务器上生成新的登记链接恢复访问/)).toBeInTheDocument();
  });

  it('shows the issued enrollment link with its expiry', async () => {
    apiFetch.mockImplementation(async (path: string) =>
      path === '/api/auth/passkeys/enroll-link'
        ? jsonResponse(200, { url: 'https://nano.example.test/runtime/passkey/enroll#code', expiresAt: soon() })
        : jsonResponse(200, { passkeys: DEVICES }),
    );
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getByRole('button', { name: '生成登记链接' }));
    expect(await screen.findByRole('img', { name: '用要添加的设备扫描二维码' })).toBeInTheDocument();
    expect(document.querySelector('[data-link-countdown]')).toHaveTextContent(/^(09:5\d|10:00)$/);
    fireEvent.click(screen.getByRole('button', { name: '复制链接' }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://nano.example.test/runtime/passkey/enroll#code'),
    );
  });

  it('says the link has expired once its time is up, and issues a fresh one on regenerate', async () => {
    let issued = 0;
    apiFetch.mockImplementation(async (path: string) => {
      if (path !== '/api/auth/passkeys/enroll-link') return jsonResponse(200, { passkeys: DEVICES });
      issued += 1;
      return jsonResponse(200, {
        url: `https://nano.example.test/runtime/passkey/enroll#code-${issued}`,
        expiresAt: issued === 1 ? Math.floor(Date.now() / 1000) - 5 : soon(),
      });
    });
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getByRole('button', { name: '生成登记链接' }));
    expect(await screen.findByText('链接已过期，请重新生成。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    await waitFor(() => expect(document.querySelector('[data-link-countdown]')).not.toBeNull());
    expect(screen.queryByText('链接已过期，请重新生成。')).not.toBeInTheDocument();
    expect(issued).toBe(2);
  });

  it('re-verifies with a passkey and retries when the host wants a recent sign-in', async () => {
    let linkCalls = 0;
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/passkeys/enroll-link') {
        linkCalls += 1;
        return linkCalls === 1
          ? jsonResponse(403, { error: 'reauth_required' })
          : jsonResponse(200, { url: 'https://nano.example.test/runtime/passkey/enroll#code', expiresAt: soon() });
      }
      if (path === '/api/auth/passkey/login/options') return jsonResponse(200, { challenge: 'c' });
      if (path === '/api/auth/passkey/login/verify') return jsonResponse(200, { ok: true });
      return jsonResponse(200, { passkeys: DEVICES });
    });
    startAuthentication.mockResolvedValue({ id: 'cred-1' });
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getByRole('button', { name: '生成登记链接' }));
    expect(await screen.findByRole('dialog', { name: '重新验证身份' })).toBeInTheDocument();
    expect(startAuthentication).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '用 Passkey 验证' }));
    expect(await screen.findByRole('img', { name: '用要添加的设备扫描二维码' })).toBeInTheDocument();
    expect(startAuthentication).toHaveBeenCalledTimes(1);
    expect(linkCalls).toBe(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not delete when the passkey prompt is cancelled', async () => {
    const deletes: string[] = [];
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deletes.push(path);
        return jsonResponse(403, { error: 'reauth_required' });
      }
      if (path === '/api/auth/passkey/login/options') return jsonResponse(200, { challenge: 'c' });
      return jsonResponse(200, { passkeys: DEVICES });
    });
    startAuthentication.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }));
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    fireEvent.click(await screen.findByRole('button', { name: '用 Passkey 验证' }));
    await waitFor(() => expect(startAuthentication).toHaveBeenCalledTimes(1));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '重新验证身份' })).getByRole('button', { name: '取消' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(deletes).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ends the browser session from the sign-out control', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    renderPage();
    await screen.findByText('MacBook Pro');

    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));

    await waitFor(() => expect(fakeSession.logout).toHaveBeenCalledTimes(1));
  });

  it('hides the sign-out control on the loopback entry, whose logout does nothing', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    renderPage('local');
    await screen.findByText('MacBook Pro');

    expect(screen.queryByRole('button', { name: '退出登录' })).not.toBeInTheDocument();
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

describe('PasskeysPage mounted four-language state', () => {
  it('retains rename input, a removal confirmation and an issued link without any extra requests', async () => {
    const url = 'https://panel.example.test/runtime/passkey/enroll#demo-code';
    apiFetch.mockImplementation(async (path: string) =>
      path === '/api/auth/passkeys/enroll-link'
        ? jsonResponse(200, { url, expiresAt: soon() })
        : jsonResponse(200, { passkeys: DEVICES }),
    );
    const engine = await passkeysEngine();
    renderPage(undefined, engine);
    await screen.findByText('MacBook Pro');
    fireEvent.click(screen.getAllByRole('button', { name: '改名' })[0]);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Demo device 日本語 <keep>' } });
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '生成登记链接' }));
    await screen.findByRole('img', { name: '用要添加的设备扫描二维码' });
    const calls = apiFetch.mock.calls.length;
    expect(calls).toBe(2);
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = passkeysResources[locale].translation.passkeys;
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(copy.devices.title);
      expect(screen.getByRole('textbox')).toBe(input);
      expect(input).toHaveValue('Demo device 日本語 <keep>');
      expect(
        screen.getByText(engine.t('passkeys.devices.removeConfirmTitle', { device: 'iPhone 15 Pro', remaining: 1 })),
      ).toBeInTheDocument();
      expect(screen.getByText(copy.devices.removeConfirmBody)).toBeInTheDocument();
      expect(screen.getByText(copy.devices.removeConfirmRecovery)).toBeInTheDocument();
      expect(screen.getByText(copy.add.note)).toBeInTheDocument();
      expect(screen.getByText(copy.add.linkNote)).toBeInTheDocument();
      expect(screen.getByRole('img', { name: engine.t('passkeys.add.scan') })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: copy.devices.removeConfirm })).toBeInTheDocument();
      expect(apiFetch).toHaveBeenCalledTimes(calls);
      expect(startAuthentication).not.toHaveBeenCalled();
      expect(fakeSession.refresh).not.toHaveBeenCalled();
      expect(fakeSession.logout).not.toHaveBeenCalled();
    }
  });

  it('counts the final registered credential rather than physical devices in every language', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: [DEVICES[0]] }));
    const engine = await passkeysEngine();
    renderPage(undefined, engine);
    await screen.findByText('MacBook Pro');
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(
        screen.getByText(engine.t('passkeys.devices.removeConfirmLastTitle', { device: 'MacBook Pro' })),
      ).toBeInTheDocument();
      expect(apiFetch).toHaveBeenCalledTimes(1);
    }
  });

  it.each([409, 500])('redraws an existing list response %s without refetching', async (status) => {
    apiFetch.mockResolvedValue(jsonResponse(status, { error: 'demo_error' }));
    const engine = await passkeysEngine();
    renderPage(undefined, engine);
    const key = 'productError.passkeyListFailed';
    await screen.findByText(engine.t(key, { error: 'HTTP 500' }));
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByText(engine.t(key, { error: 'HTTP 500' }))).toBeInTheDocument();
      expect(apiFetch).toHaveBeenCalledTimes(1);
      expect(startAuthentication).not.toHaveBeenCalled();
    }
  });
});

describe('device failure recovery and successful writes', () => {
  it.each(['rename', 'remove'] as const)(
    'preserves the confirmed %s fact when only the following list read fails',
    async (operation) => {
      let reads = 0,
        writes = 0;
      apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === '/api/auth/passkeys') {
          reads++;
          return reads === 1
            ? jsonResponse(200, { passkeys: DEVICES })
            : jsonResponse(500, { error: 'private list error' });
        }
        writes++;
        expect(init?.method).toBe(operation === 'rename' ? 'PATCH' : 'DELETE');
        return jsonResponse(200, { ok: true });
      });
      const engine = await passkeysEngine();
      renderPage(undefined, engine);
      await screen.findByText('MacBook Pro');
      if (operation === 'rename') {
        fireEvent.click(screen.getAllByRole('button', { name: '改名' })[0]);
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Demo new name' } });
        fireEvent.click(screen.getByRole('button', { name: '保存' }));
      } else {
        fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]);
        fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
      }
      await screen.findByRole('status');
      for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByRole('status')).toHaveTextContent(engine.t('passkeys.writeConfirmed'));
        expect(screen.getByRole('alert')).toHaveTextContent(engine.t('productError.passkeyListFailed'));
        expect(screen.getByText('MacBook Pro')).toBeInTheDocument();
        expect(writes).toBe(1);
        expect(reads).toBe(2);
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.retryRead') }));
      await waitFor(() => expect(reads).toBe(3));
      expect(writes).toBe(1);
    },
  );
  it.each(['rename', 'remove', 'link'] as const)(
    'redraws %s failure with drafts and confirmations retained',
    async (operation) => {
      apiFetch.mockImplementation(async (path: string) =>
        path === '/api/auth/passkeys'
          ? jsonResponse(200, { passkeys: DEVICES })
          : jsonResponse(500, { error: 'Private 内部 SDK failure' }),
      );
      const engine = await passkeysEngine();
      renderPage(undefined, engine);
      await screen.findByText('MacBook Pro');
      fireEvent.click(screen.getAllByRole('button', { name: '改名' })[0]);
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: 'Demo unsaved 日本語' } });
      fireEvent.click(screen.getByRole('button', { name: '删除' }));
      fireEvent.click(
        screen.getByRole('button', {
          name: operation === 'rename' ? '保存' : operation === 'remove' ? '确认删除' : '生成登记链接',
        }),
      );
      await screen.findByRole('alert');
      const count = apiFetch.mock.calls.length;
      const key =
        operation === 'rename'
          ? 'productError.passkeyRenameFailed'
          : operation === 'remove'
            ? 'productError.passkeyRemoveFailed'
            : 'productError.passkeyEnrollLinkFailed';
      for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
        await act(() => engine.changeLanguage(locale));
        expect(screen.getByRole('alert')).toHaveTextContent(engine.t(key));
        expect(screen.getByRole('textbox')).toBe(input);
        expect(input).toHaveValue('Demo unsaved 日本語');
        expect(screen.getByRole('button', { name: engine.t('passkeys.devices.removeConfirm') })).toBeInTheDocument();
        expect(document.body.textContent).not.toContain('Private');
        expect(apiFetch).toHaveBeenCalledTimes(count);
      }
    },
  );
  it.each([
    null,
    [],
    { passkeys: null },
    { passkeys: [{ credentialId: 3 }] },
    { passkeys: [{ ...DEVICES[0], lastUsedAt: 4 }] },
  ])('does not turn a malformed list %j into an empty list', async (body) => {
    apiFetch.mockResolvedValue(jsonResponse(200, body));
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('服务器响应无法识别');
    expect(screen.queryByText('还没有登记任何设备')).not.toBeInTheDocument();
  });
  it('redraws a stored logout failure on the management page without calling logout or refresh', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    const engine = await passkeysEngine();
    renderPage(undefined, engine);
    await screen.findByText('MacBook Pro');
    fakeSession.logoutFailure = productFailure('auth_logout_failed', {});
    for (const locale of ['en', 'zh-HK', 'ja', 'zh-CN'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('alert')).toHaveTextContent(engine.t('productError.authLogoutFailed'));
      expect(apiFetch).toHaveBeenCalledTimes(1);
      expect(fakeSession.refresh).not.toHaveBeenCalled();
      expect(fakeSession.logout).not.toHaveBeenCalled();
    }
  });
});

it('reads session reality from logout recovery without retrying logout or a device write', async () => {
  apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
  const engine = await passkeysEngine();
  renderPage(undefined, engine);
  await screen.findByText('MacBook Pro');
  fakeSession.logoutFailure = productFailure('auth_logout_failed', {});
  await act(() => engine.changeLanguage('en'));
  fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.retryRead') }));
  expect(fakeSession.refresh).toHaveBeenCalledTimes(1);
  expect(fakeSession.logout).not.toHaveBeenCalled();
  expect(apiFetch).toHaveBeenCalledTimes(1);
});

describe('authenticator and recovery codes on the access-devices page', () => {
  const SETUP = {
    setupId: 'setup-1',
    otpauthUri: 'otpauth://totp/NanoClaw:nano.example.test?secret=AAAAAAAAAAAAAAAA&issuer=NanoClaw',
    manualKey: 'AAAA AAAA AAAA AAAA',
    expiresAt: 1789700000,
  };
  const CODES = Array.from({ length: 10 }, (_, i) => `000${i}-1111-2222-3333-4444-5555-6666`);

  it('binds only after the first code, then shows the first codes once', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    const bodies: unknown[] = [];
    fallbackFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.body) bodies.push(JSON.parse(String(init.body)));
      if (path === '/api/auth/totp/setup') return jsonResponse(200, SETUP);
      if (path === '/api/auth/totp/confirm') return jsonResponse(200, { ok: true, recoveryCodes: CODES });
      return jsonResponse(200, FALLBACKS);
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '绑定验证器' }));
    expect(await screen.findByRole('img', { name: '验证器二维码' })).toBeInTheDocument();
    expect(screen.getByText('AAAA AAAA AAAA AAAA')).toBeInTheDocument();
    expect(screen.getByText('10 分钟内完成；确认前原有验证器继续有效。')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('6 位数字'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: '确认绑定' }));
    expect(await screen.findByText('新的 10 个备用码，只显示这一次')).toBeInTheDocument();
    for (const code of CODES) expect(screen.getByText(code)).toBeInTheDocument();
    expect(bodies).toContainEqual({ setupId: 'setup-1', code: '123456' });
    expect(screen.queryByRole('img', { name: '验证器二维码' })).not.toBeInTheDocument();

    expect(screen.getByRole('button', { name: '完成' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: '我已保存这些备用码' }));
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.queryByText(CODES[0])).not.toBeInTheDocument();
    expect(fallbackFetch.mock.calls.filter(([path]) => path === '/api/auth/totp/confirm')).toHaveLength(1);
  });

  it('keeps the setup open and shows the typed failure for a wrong first code', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    const failure = productFailure('auth_totp_invalid', {});
    fallbackFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/totp/setup') return jsonResponse(200, SETUP);
      if (path === '/api/auth/totp/confirm')
        return jsonResponse(400, { error: 'invalid_code', errorCode: failure.code, errorMessage: failure.message });
      return jsonResponse(200, FALLBACKS);
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: '绑定验证器' }));
    fireEvent.change(await screen.findByPlaceholderText('6 位数字'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: '确认绑定' }));
    expect(await screen.findByText('验证码不正确或已用过')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: '验证器二维码' })).toBeInTheDocument();
  });

  it('says why binding is impossible without a persistent signing secret', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    fallbackFetch.mockImplementation(async () => jsonResponse(200, { ...FALLBACKS, available: false }));
    renderPage();
    expect(await screen.findByText(/NANOCLAW_DASHBOARD_AUTH_SECRET/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '绑定验证器' })).not.toBeInTheDocument();
  });

  it('confirms before regenerating and shows the new codes once', async () => {
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    fallbackFetch.mockImplementation(async (path: string) =>
      path === '/api/auth/recovery/regenerate'
        ? jsonResponse(200, { ok: true, recoveryCodes: CODES })
        : jsonResponse(200, {
            available: true,
            totp: { enabled: true, enabledAt: '2026-10-23T06:20:00.000Z' },
            recovery: { unused: 8 },
          }),
    );
    renderPage();
    expect(await screen.findByText('剩余 8 个未使用')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新生成备用码' }));
    expect(screen.getByText('重新生成后，之前的备用码全部失效。')).toBeInTheDocument();
    expect(fallbackFetch.mock.calls.some(([path]) => path === '/api/auth/recovery/regenerate')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }));
    expect(await screen.findByText(CODES[9])).toBeInTheDocument();
  });

  it('re-verifies with an authenticator code instead of a passkey, then retries the write', async () => {
    apiFetch.mockImplementation(async (path: string) =>
      path === '/api/auth/totp/login' ? jsonResponse(200, { ok: true }) : jsonResponse(200, { passkeys: DEVICES }),
    );
    let setups = 0;
    fallbackFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/totp/setup') {
        setups += 1;
        return setups === 1 ? jsonResponse(403, { error: 'reauth_required' }) : jsonResponse(200, SETUP);
      }
      return jsonResponse(200, { ...FALLBACKS, totp: { enabled: true, enabledAt: '2026-10-23T06:20:00.000Z' } });
    });
    renderPage();
    fakeSession.methods = { passkey: true, totp: true, recovery: true };
    fireEvent.click(await screen.findByRole('button', { name: '重新绑定' }));
    const dialog = await screen.findByRole('dialog', { name: '重新验证身份' });
    fireEvent.click(within(dialog).getByRole('button', { name: '使用验证器验证码' }));
    fireEvent.change(within(dialog).getByPlaceholderText('6 位数字'), { target: { value: '123456' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '验证' }));
    expect(await screen.findByRole('img', { name: '验证器二维码' })).toBeInTheDocument();
    expect(setups).toBe(2);
    expect(startAuthentication).not.toHaveBeenCalled();
  });

  it('marks the passkey this browser uses and verifies another before making it the default', async () => {
    window.localStorage.setItem('nanoclaw-passkey-default', 'cred-1');
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/api/auth/passkey/login/options') return jsonResponse(200, { challenge: 'c' });
      if (path === '/api/auth/passkey/login/verify') return jsonResponse(200, { ok: true });
      return jsonResponse(200, { passkeys: DEVICES });
    });
    startAuthentication.mockResolvedValue({ id: 'cred-2' });
    renderPage('passkey');
    expect(await screen.findByText('本浏览器默认')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: '设为本浏览器默认' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]);
    await waitFor(() => expect(window.localStorage.getItem('nanoclaw-passkey-default')).toBe('cred-2'));
    expect(startAuthentication.mock.calls[0][0].optionsJSON.allowCredentials).toEqual([
      { id: 'cred-2', type: 'public-key' },
    ]);
  });

  it('offers no default marking on the loopback entry, which cannot run WebAuthn for the public site', async () => {
    window.localStorage.setItem('nanoclaw-passkey-default', 'cred-1');
    apiFetch.mockResolvedValue(jsonResponse(200, { passkeys: DEVICES }));
    renderPage('local');
    await screen.findByText('MacBook Pro');
    expect(screen.queryByText('本浏览器默认')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '设为本浏览器默认' })).not.toBeInTheDocument();
  });
});
