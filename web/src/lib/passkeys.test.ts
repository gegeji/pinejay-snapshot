import { afterEach, describe, expect, it, vi } from 'vitest';
import { productFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError } from './apiError';

const apiFetch = vi.fn();
const startAuthentication = vi.fn();
const startRegistration = vi.fn();
vi.mock('./apiFetch', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => startAuthentication(...args),
  startRegistration: (...args: unknown[]) => startRegistration(...args),
}));
const {
  loginWithPasskey,
  registerPasskey,
  fetchWithRecentPasskey,
  readPasskeyResponse,
  isWriteConfirmation,
  passkeyPresentation,
  PasskeyError,
  rememberedPasskey,
  syncAcceptedPasskeys,
  fetchWithRecentAuth,
} = await import('./passkeys');
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
afterEach(() => vi.resetAllMocks());

function setupCeremony() {
  apiFetch
    .mockResolvedValueOnce(json(200, { challenge: 'demo-challenge' }))
    .mockResolvedValueOnce(json(200, { ok: true }));
  startAuthentication.mockResolvedValue({ id: 'demo-credential' });
  startRegistration.mockResolvedValue({ id: 'demo-credential' });
}
describe('passkey response and source boundary', () => {
  it.each([null, [], {}, { ok: false }, 'internal error'])('rejects an invalid 2xx confirmation %j', async (body) => {
    await expect(readPasskeyResponse(json(200, body), 'rename', isWriteConfirmation)).rejects.toMatchObject({
      failure: {
        code: body && typeof body === 'object' && 'ok' in body ? 'passkey_rename_failed' : 'passkey_invalid_response',
      },
    });
  });
  it.each([401, 409, 500])('does not infer a reason solely from status %s or arbitrary legacy text', async (status) => {
    const response = json(status, { error: '内部存储 Error <script> SDK failure' });
    let error: unknown;
    try {
      await readPasskeyResponse(response, 'list', isWriteConfirmation);
    } catch (caught) {
      error = caught;
    }
    expect(passkeyPresentation(error, 'list')).toEqual({ failure: productFailure('passkey_list_failed', {}) });
    expect((error as Error).message).not.toContain('script');
  });
  it('does not conflate registration unauthenticated with passkey verification failure', async () => {
    await expect(
      readPasskeyResponse(json(401, { error: 'unauthenticated' }), 'register', isWriteConfirmation),
    ).rejects.toMatchObject({ failure: { code: 'auth_unauthenticated' } });
  });
  it('uses only valid typed metadata and drops an attempted raw escape', async () => {
    const failure = productFailure('auth_origin_not_allowed', {});
    await expect(
      readPasskeyResponse(
        json(403, { error: 'origin_not_allowed', errorCode: failure.code, errorMessage: failure.message }),
        'login',
        isWriteConfirmation,
      ),
    ).rejects.toMatchObject({ failure });
    await expect(
      readPasskeyResponse(
        json(500, {
          errorCode: 'passkey_login_failed',
          errorMessage: { key: 'productError.passkeyLoginFailed', params: { raw: 'leak' } },
        }),
        'rename',
        isWriteConfirmation,
      ),
    ).rejects.toMatchObject({ failure: { code: 'passkey_rename_failed' } });
  });
  it('reads the body once and classifies JSON failure without exposing the parser', async () => {
    const response = {
      ok: true,
      status: 200,
      json: vi.fn().mockRejectedValue(new SyntaxError('secret <body>')),
    } as unknown as Response;
    await expect(readPasskeyResponse(response, 'session', isWriteConfirmation)).rejects.toMatchObject({
      failure: { code: 'auth_invalid_session_response' },
    });
    expect(response.json).toHaveBeenCalledTimes(1);
  });
  it.each([
    new Error('internal English failure'),
    new Error('内部失败'),
    new PasskeyError('unknown', 'WebAuthn SDK: looks external'),
    '<svg>',
  ])('does not trust internal exceptions %s', (error) => {
    expect(passkeyPresentation(error, 'register')).toEqual({
      failure: productFailure('passkey_registration_failed', {}),
    });
  });
  it.each(['login', 'register'] as const)(
    'preserves raw diagnostics only from the actual %s SDK call',
    async (flow) => {
      setupCeremony();
      const diagnostic = 'SDK demo {{template}} <code>日本語</code>';
      (flow === 'login' ? startAuthentication : startRegistration).mockRejectedValueOnce(new Error(diagnostic));
      let error: unknown;
      try {
        await (flow === 'login' ? loginWithPasskey() : registerPasskey({ deviceLabel: 'Demo device' }));
      } catch (caught) {
        error = caught;
      }
      expect(passkeyPresentation(error, flow)).toEqual({
        failure: productFailure('passkey_sdk_failed', {}),
        diagnostic,
      });
      expect(apiFetch).toHaveBeenCalledTimes(1);
    },
  );
  it.each(['AbortError', 'NotAllowedError'])('uses incomplete verification wording for %s', async (name) => {
    setupCeremony();
    startAuthentication.mockRejectedValueOnce(new DOMException('demo original', name));
    await expect(loginWithPasskey()).rejects.toMatchObject({ code: 'cancelled' });
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
  it('does not stringify non-Error SDK values', async () => {
    setupCeremony();
    startAuthentication.mockRejectedValueOnce({ toString: () => 'DO NOT DISPLAY' });
    let error: unknown;
    try {
      await loginWithPasskey();
    } catch (caught) {
      error = caught;
    }
    expect(passkeyPresentation(error, 'login')).toEqual({ failure: productFailure('passkey_sdk_failed', {}) });
  });
  it('rejects invalid options before invoking the SDK and contains network failures', async () => {
    apiFetch.mockResolvedValueOnce(json(200, { challenge: 12 }));
    await expect(loginWithPasskey()).rejects.toMatchObject({ failure: { code: 'passkey_invalid_response' } });
    expect(startAuthentication).not.toHaveBeenCalled();
    apiFetch.mockRejectedValueOnce(new Error('network secret'));
    await expect(loginWithPasskey()).rejects.toMatchObject({ failure: { code: 'passkey_network_failed' } });
  });
});

describe('recent passkey authentication', () => {
  const path = '/api/auth/passkeys/demo-credential';
  const init = { method: 'DELETE', headers: { 'x-demo': 'value' }, body: 'demo-body' };
  it('authenticates once, then retries the exact path/init once even if still rejected', async () => {
    apiFetch
      .mockResolvedValueOnce(json(403, { error: 'reauth_required' }))
      .mockResolvedValueOnce(json(200, { challenge: 'demo' }))
      .mockResolvedValueOnce(json(200, { ok: true }))
      .mockResolvedValueOnce(json(403, { error: 'reauth_required' }));
    startAuthentication.mockResolvedValue({ id: 'demo' });
    const response = await fetchWithRecentPasskey(path, init);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'reauth_required' });
    expect(startAuthentication).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls.filter(([p]) => p === path)).toEqual([
      [path, init],
      [path, init],
    ]);
    expect(apiFetch.mock.calls[3][1]).toBe(init);
  });
  it.each([
    [401, 'unauthenticated'],
    [403, 'origin_not_allowed'],
    [403, 'invalid_loopback_token'],
  ] as const)('does not reauthenticate %s/%s and leaves the response readable', async (status, error) => {
    apiFetch.mockResolvedValueOnce(json(status, { error }));
    const response = await fetchWithRecentPasskey(path, init);
    expect(await response.json()).toEqual({ error });
    expect(startAuthentication).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
  it('does not retry the write when the SDK step did not complete', async () => {
    apiFetch
      .mockResolvedValueOnce(json(403, { error: 'reauth_required' }))
      .mockResolvedValueOnce(json(200, { challenge: 'demo' }));
    startAuthentication.mockRejectedValueOnce(new DOMException('demo', 'NotAllowedError'));
    await expect(fetchWithRecentPasskey(path, init)).rejects.toBeInstanceOf(PasskeyError);
    expect(apiFetch.mock.calls.filter(([p]) => p === path)).toHaveLength(1);
  });
});

describe('one default passkey per browser and credential-manager signals', () => {
  const unknown = productFailure('passkey_unknown_credential', {});
  const invalid = productFailure('passkey_verification_failed', {});
  const signalUnknownCredential = vi.fn(async (_options: { rpId: string; credentialId: string }) => {});
  const signalAllAcceptedCredentials = vi.fn(
    async (_options: { rpId: string; userId: string; allAcceptedCredentialIds: string[] }) => {},
  );
  function withSignalApi(api: Record<string, unknown> = { signalUnknownCredential, signalAllAcceptedCredentials }) {
    vi.stubGlobal(
      'PublicKeyCredential',
      Object.assign(function PublicKeyCredential() {}, api),
    );
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('narrows the request to the remembered passkey and remembers the one that verified', async () => {
    setupCeremony();
    await loginWithPasskey({ credentialId: 'remembered-id' });
    expect(startAuthentication.mock.calls[0][0].optionsJSON.allowCredentials).toEqual([
      { id: 'remembered-id', type: 'public-key' },
    ]);
    expect(rememberedPasskey()).toBe('demo-credential');
  });

  it('leaves the request open without a remembered passkey', async () => {
    setupCeremony();
    await loginWithPasskey();
    expect(startAuthentication.mock.calls[0][0].optionsJSON.allowCredentials).toBeUndefined();
  });

  it('signals and forgets only a credential the host reports as unknown', async () => {
    withSignalApi();
    window.localStorage.setItem('nanoclaw-passkey-default', 'demo-credential');
    apiFetch
      .mockResolvedValueOnce(json(200, { challenge: 'c' }))
      .mockResolvedValueOnce(
        json(401, { error: 'unknown_credential', errorCode: unknown.code, errorMessage: unknown.message }),
      );
    startAuthentication.mockResolvedValue({ id: 'demo-credential' });
    await expect(loginWithPasskey({ credentialId: 'demo-credential' })).rejects.toBeInstanceOf(ApiError);
    expect(rememberedPasskey()).toBeNull();
    await vi.waitFor(() =>
      expect(signalUnknownCredential).toHaveBeenCalledWith({
        rpId: window.location.hostname,
        credentialId: 'demo-credential',
      }),
    );
  });

  it.each([
    [
      'a verification failure',
      () => json(401, { error: 'invalid_passkey', errorCode: invalid.code, errorMessage: invalid.message }),
    ],
    ['a server failure', () => json(500, { error: 'passkey_request_failed' })],
  ])('does not signal or forget after %s', async (_name, response) => {
    withSignalApi();
    window.localStorage.setItem('nanoclaw-passkey-default', 'demo-credential');
    apiFetch.mockResolvedValueOnce(json(200, { challenge: 'c' })).mockResolvedValueOnce(response());
    startAuthentication.mockResolvedValue({ id: 'demo-credential' });
    await expect(loginWithPasskey({ credentialId: 'demo-credential' })).rejects.toBeInstanceOf(ApiError);
    expect(rememberedPasskey()).toBe('demo-credential');
    expect(signalUnknownCredential).not.toHaveBeenCalled();
  });

  it('does not signal after a network failure or a cancelled prompt', async () => {
    withSignalApi();
    apiFetch.mockResolvedValueOnce(json(200, { challenge: 'c' })).mockRejectedValueOnce(new TypeError('offline'));
    startAuthentication.mockResolvedValue({ id: 'demo-credential' });
    await expect(loginWithPasskey()).rejects.toBeInstanceOf(ApiError);
    apiFetch.mockResolvedValueOnce(json(200, { challenge: 'c' }));
    startAuthentication.mockRejectedValueOnce(new DOMException('demo', 'NotAllowedError'));
    await expect(loginWithPasskey()).rejects.toBeInstanceOf(PasskeyError);
    expect(signalUnknownCredential).not.toHaveBeenCalled();
  });

  it('sends the accepted set after sign-in, but never an empty set', async () => {
    withSignalApi();
    apiFetch.mockResolvedValueOnce(
      json(200, { rpId: 'nano.example.test', userId: 'dXNlcg', credentialIds: ['a', 'b'] }),
    );
    await syncAcceptedPasskeys();
    expect(apiFetch).toHaveBeenCalledWith('/api/auth/passkeys/sync');
    expect(signalAllAcceptedCredentials).toHaveBeenCalledWith({
      rpId: 'nano.example.test',
      userId: 'dXNlcg',
      allAcceptedCredentialIds: ['a', 'b'],
    });
    apiFetch.mockResolvedValueOnce(json(200, { rpId: 'nano.example.test', userId: 'dXNlcg', credentialIds: [] }));
    await syncAcceptedPasskeys();
    expect(signalAllAcceptedCredentials).toHaveBeenCalledTimes(1);
  });

  it('skips the accepted set entirely without the Signal API', async () => {
    await syncAcceptedPasskeys();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('never lets a refused or hanging signal block sign-in', async () => {
    vi.useFakeTimers();
    try {
      withSignalApi({
        signalUnknownCredential: () => new Promise(() => {}),
        signalAllAcceptedCredentials: () => Promise.reject(new Error('refused')),
      });
      apiFetch
        .mockResolvedValueOnce(json(200, { challenge: 'c' }))
        .mockResolvedValueOnce(json(200, { ok: true }))
        .mockResolvedValueOnce(json(200, { rpId: 'r', userId: 'u', credentialIds: ['x'] }));
      startAuthentication.mockResolvedValue({ id: 'demo-credential' });
      await expect(loginWithPasskey()).resolves.toBe('demo-credential');
      await expect(syncAcceptedPasskeys()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('re-verification before a sensitive write', () => {
  const path = '/api/auth/recovery/regenerate';
  const init = { method: 'POST', body: '{}' };
  it('runs the page-supplied re-verification once and retries the same request', async () => {
    apiFetch
      .mockResolvedValueOnce(json(403, { error: 'reauth_required' }))
      .mockResolvedValueOnce(json(200, { ok: true }));
    const reauth = vi.fn(async () => {});
    const response = await fetchWithRecentAuth(path, init, reauth, 'regenerate');
    expect(response.status).toBe(200);
    expect(reauth).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls).toEqual([
      [path, init],
      [path, init],
    ]);
    expect(startAuthentication).not.toHaveBeenCalled();
  });
  it('does not send the write again when re-verification is cancelled', async () => {
    apiFetch.mockResolvedValueOnce(json(403, { error: 'reauth_required' }));
    await expect(fetchWithRecentAuth(path, init, async () => Promise.reject(new Error('cancelled')))).rejects.toThrow();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});
