import { productErrorResources } from '../../../src/shared/i18n/product-error-copy';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import i18next, { type i18n } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { passkeysResources } from '../../../src/shared/i18n/passkeys-copy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

import type { UseSession } from '../hooks/useSession';
import { webI18n } from '../i18n';
import { PasskeyError } from '../lib/passkeys';

let fakeSession: UseSession;
vi.mock('../lib/session-context', () => ({ useSessionContext: () => fakeSession }));

const registerPasskey = vi.fn(async (_input: { enrollCode?: string; deviceLabel: string }) => {});
vi.mock('../lib/passkeys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/passkeys')>()),
  registerPasskey: (input: { enrollCode?: string; deviceLabel: string }) => registerPasskey(input),
}));

const { default: PasskeyEnrollPage, resetCapturedEnrollCode } = await import('./PasskeyEnrollPage');

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
let userAgent: { mockRestore(): void } | null = null;

function baseSession(over: Partial<UseSession> = {}): UseSession {
  return {
    loading: false,
    configured: false,
    authenticated: false,
    error: null,
    refresh: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    ...over,
  };
}

function HashProbe() {
  return <span data-testid="hash">{useLocation().hash}</span>;
}

function renderEnroll(hash: string, engine?: i18n) {
  const tree = (
    <MemoryRouter initialEntries={[`/passkey/enroll${hash}`]}>
      <HashProbe />
      <Routes>
        <Route path="/passkey/enroll" element={<PasskeyEnrollPage />} />
        <Route path="/" element={<div>APP HOME</div>} />
      </Routes>
    </MemoryRouter>
  );
  return render(engine ? <I18nextProvider i18n={engine}>{tree}</I18nextProvider> : tree);
}

beforeEach(() => {
  fakeSession = baseSession();
  resetCapturedEnrollCode();
});

afterEach(async () => {
  cleanup();
  vi.clearAllMocks();
  delete (window as { TelegramWebviewProxy?: unknown }).TelegramWebviewProxy;
  userAgent?.mockRestore();
  userAgent = null;
  registerPasskey.mockImplementation(async () => {});
  await act(() => webI18n.changeLanguage('zh-CN'));
});

describe('PasskeyEnrollPage', () => {
  it('takes the code from the fragment and clears it from the address bar', async () => {
    renderEnroll('#enroll-code-value');
    expect(screen.getByRole('button', { name: /用指纹或面容登记/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('hash')).toHaveTextContent(''));
  });

  it('refuses a link with no code and points at the host command', () => {
    renderEnroll('');
    expect(screen.getByText(/链接不完整/)).toBeInTheDocument();
    expect(screen.getByText(/dashboard-passkey\.ts enroll/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('registers with the code and the device name, then re-probes the session', async () => {
    const refresh = vi.fn(async () => {});
    fakeSession = baseSession({ refresh });
    renderEnroll('#enroll-code-value');

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'MacBook Pro' } });
    fireEvent.click(screen.getByRole('button', { name: /用指纹或面容登记/ }));

    await waitFor(() =>
      expect(registerPasskey).toHaveBeenCalledWith({ enrollCode: 'enroll-code-value', deviceLabel: 'MacBook Pro' }),
    );
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('inside Telegram on iOS, hands the link with its code to Safari instead of failing the ceremony', async () => {
    Object.assign(window, { TelegramWebviewProxy: { postEvent: () => {} } });
    userAgent = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(IPHONE_UA);
    renderEnroll('#abc123');

    expect(screen.getByRole('alert')).toHaveTextContent(/Telegram 内置浏览器不能使用 Passkey/);
    await waitFor(() => expect(screen.getByTestId('hash')).toHaveTextContent(''));
    expect(screen.getByRole('link', { name: '在 Safari 中打开' }).getAttribute('href')).toMatch(
      /^x-safari-https?:\/\/[^#]+#abc123$/,
    );
    expect(screen.queryByRole('button', { name: /用指纹或面容登记/ })).not.toBeInTheDocument();
    expect(registerPasskey).not.toHaveBeenCalled();
  });

  it('explains an expired link instead of leaving the form usable', async () => {
    registerPasskey.mockRejectedValueOnce(new PasskeyError('invalid_enroll_code'));
    renderEnroll('#stale-code');

    fireEvent.click(screen.getByRole('button', { name: /用指纹或面容登记/ }));
    expect(await screen.findByText(/链接无效、已过期或已使用/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText(/dashboard-passkey\.ts enroll/)).toBeInTheDocument();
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

describe('PasskeyEnrollPage mounted four-language states', () => {
  it.each([
    ['cancelled', 'productError.passkeyIncomplete', null],
    ['rate_limited', 'productError.passkeyRateLimited', null],
    ['invalid_enroll_code', 'productError.passkeyInvalidEnrollCode', null],
    ['unknown', 'productError.passkeyRegistrationFailed', null],
  ] as const)(
    'redraws an existing %s failure and retains the captured code and input without retrying',
    async (code, title, detail) => {
      registerPasskey.mockRejectedValueOnce(new PasskeyError(code, 'Demo diagnostic'));
      const engine = await passkeysEngine();
      renderEnroll('#demo-enrollment-code', engine);
      const input = screen.getByRole('textbox');
      fireEvent.change(input, { target: { value: 'Demo device 日本語 <keep>' } });
      fireEvent.click(
        screen.getByRole('button', { name: passkeysResources['zh-CN'].translation.passkeys.enroll.submit }),
      );
      await screen.findByRole('alert');
      for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
        await act(() => engine.changeLanguage(locale));
        const copy = passkeysResources[locale].translation.passkeys.enroll;
        expect(screen.getByRole('heading')).toHaveTextContent(copy.title);
        expect(screen.getByRole('alert')).toHaveTextContent(engine.t(title, { error: 'Demo diagnostic' }));
        if (detail) expect(screen.getByRole('alert')).toHaveTextContent(engine.t(detail));
        if (code === 'invalid_enroll_code') {
          expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
          expect(screen.queryByRole('button')).not.toBeInTheDocument();
          expect(screen.getByText('pnpm exec tsx scripts/dashboard-passkey.ts enroll')).toBeInTheDocument();
        } else {
          expect(screen.getByRole('textbox')).toBe(input);
          expect(input).toHaveValue('Demo device 日本語 <keep>');
          expect(screen.getByRole('button', { name: copy.submit })).toBeInTheDocument();
          expect(screen.getByText(copy.linkValid)).toBeInTheDocument();
        }
        expect(screen.getByTestId('hash')).toHaveTextContent('');
        expect(registerPasskey).toHaveBeenCalledTimes(1);
        expect(registerPasskey).toHaveBeenCalledWith({
          enrollCode: 'demo-enrollment-code',
          deviceLabel: 'Demo device 日本語 <keep>',
        });
        expect(fakeSession.refresh).not.toHaveBeenCalled();
      }
    },
  );

  it('redraws a missing-code recovery guide with no request or usable form', async () => {
    const engine = await passkeysEngine();
    renderEnroll('', engine);
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      const copy = passkeysResources[locale].translation.passkeys.enroll;
      expect(screen.getByRole('alert')).toHaveTextContent(copy.missingCode);
      expect(screen.getByRole('alert')).toHaveTextContent(copy.missingCodeDetail);
      expect(screen.getByText('pnpm exec tsx scripts/dashboard-passkey.ts enroll')).toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(registerPasskey).not.toHaveBeenCalled();
      expect(fakeSession.refresh).not.toHaveBeenCalled();
    }
  });
});

describe('enrollment completion probe', () => {
  it('probes once after successful registration; failed probe recovery never registers again', async () => {
    fakeSession = baseSession({ error: productFailure('auth_session_check_failed', {}) });
    const engine = await passkeysEngine();
    renderEnroll('#demo-once-code', engine);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Demo device <日本語>' } });
    fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.enroll.submit') }));
    await waitFor(() => expect(fakeSession.refresh).toHaveBeenCalledTimes(1));
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      fakeSession = { ...fakeSession };
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByText(engine.t('productError.authSessionCheckFailed'))).toBeInTheDocument();
      expect(screen.getByRole('textbox')).toHaveValue('Demo device <日本語>');
      expect(screen.queryByRole('button', { name: engine.t('passkeys.enroll.submit') })).not.toBeInTheDocument();
      expect(registerPasskey).toHaveBeenCalledTimes(1);
      expect(fakeSession.refresh).toHaveBeenCalledTimes(1);
    }
    fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.retryRead') }));
    expect(fakeSession.refresh).toHaveBeenCalledTimes(2);
    expect(registerPasskey).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('hash')).toHaveTextContent('');
  });
  it('retains the input and captured enrollment code through busy four-language redraws', async () => {
    let complete!: () => void;
    registerPasskey.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const engine = await passkeysEngine();
    renderEnroll('#demo-busy-code', engine);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Demo device 日本語' } });
    fireEvent.click(screen.getByRole('button', { name: engine.t('passkeys.enroll.submit') }));
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('textbox')).toHaveValue('Demo device 日本語');
      expect(screen.getByRole('button', { name: engine.t('passkeys.enroll.submitting') })).toBeDisabled();
      expect(registerPasskey).toHaveBeenCalledTimes(1);
    }
    await act(async () => complete());
    expect(fakeSession.refresh).toHaveBeenCalledTimes(1);
  });
});
