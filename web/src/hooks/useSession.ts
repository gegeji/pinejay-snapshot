import { useCallback, useEffect, useState } from 'react';
import { type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { clearSnapshots, setSnapshotOwner } from '../lib/snapshotStorage';
import { isRecord, isWriteConfirmation, passkeyFetch, passkeyPresentation, readPasskeyResponse } from '../lib/passkeys';

export interface SessionState {
  loading: boolean;
  configured: boolean;
  authenticated: boolean;
  username?: string;
  provider?: string;
  methods?: SignInMethods;
  error: ProductFailure | null;
}
export interface SignInMethods {
  passkey: boolean;
  totp: boolean;
  recovery: boolean;
}
export const WEBSITE_SESSION_PROVIDERS: readonly string[] = ['passkey', 'totp', 'recovery'];
function isMethods(value: unknown): value is SignInMethods {
  return (
    isRecord(value) &&
    typeof value.passkey === 'boolean' &&
    typeof value.totp === 'boolean' &&
    typeof value.recovery === 'boolean'
  );
}
export interface UseSession extends SessionState {
  logoutFailure?: ProductFailure | null;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  clearLogoutFailure?: () => void;
}
const INITIAL: SessionState = { loading: true, configured: false, authenticated: false, error: null };
function isSession(
  value: unknown,
): value is Pick<SessionState, 'configured' | 'authenticated' | 'username' | 'provider' | 'methods'> {
  return (
    isRecord(value) &&
    typeof value.configured === 'boolean' &&
    typeof value.authenticated === 'boolean' &&
    (value.username === undefined || typeof value.username === 'string') &&
    (value.provider === undefined || typeof value.provider === 'string') &&
    (value.methods === undefined || isMethods(value.methods))
  );
}
const SIGNED_IN_HINT_KEY = 'nanoclaw-signed-in';

export function wasSignedIn(): boolean {
  try {
    return window.localStorage.getItem(SIGNED_IN_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function rememberSignedIn(authenticated: boolean): void {
  try {
    if (authenticated) window.localStorage.setItem(SIGNED_IN_HINT_KEY, '1');
    else window.localStorage.removeItem(SIGNED_IN_HINT_KEY);
  } catch {}
}

function snapshotOwnerOf(provider: string | undefined, username: string | undefined): string {
  return `${provider ?? ''}:${username ?? ''}`;
}

export function useSession(): UseSession {
  const [state, setState] = useState<SessionState>(INITIAL);
  const [logoutFailure, setLogoutFailure] = useState<ProductFailure | null>(null);
  const clearLogoutFailure = useCallback(() => setLogoutFailure(null), []);
  const refresh = useCallback(async () => {
    try {
      const response = await passkeyFetch('/api/auth/session', 'session');
      const data = await readPasskeyResponse(response, 'session', isSession);
      rememberSignedIn(data.authenticated);
      if (data.authenticated) setSnapshotOwner(snapshotOwnerOf(data.provider, data.username));
      else void clearSnapshots();
      setState({
        loading: false,
        configured: data.configured,
        authenticated: data.authenticated,
        username: data.username,
        provider: data.provider,
        methods: data.methods,
        error: null,
      });
    } catch (error) {
      rememberSignedIn(false);
      setState({
        loading: false,
        configured: false,
        authenticated: false,
        error: passkeyPresentation(error, 'session').failure,
      });
    }
  }, []);
  const logout = useCallback(async () => {
    setLogoutFailure(null);
    try {
      const response = await passkeyFetch('/api/auth/logout', 'logout', { method: 'POST' });
      await readPasskeyResponse(response, 'logout', isWriteConfirmation);
      await clearSnapshots();
    } catch (error) {
      setLogoutFailure(passkeyPresentation(error, 'logout').failure);
    }
    await refresh();
  }, [refresh]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { ...state, logoutFailure, refresh, logout, clearLogoutFailure };
}
