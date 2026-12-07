import { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useMessage } from '../i18n';
import { useSessionContext } from '../lib/session-context';
import { InAppBrowserPanel, LoginCard, PasskeyButton, PasskeyNotice, SetupCommand } from '../components/PasskeyPanels';
import { CodeSignIn, OrDivider, TextAction } from '../components/AuthFallbackPanels';
import {
  passkeyPresentation,
  type PasskeyPresentation,
  isTelegramInAppBrowser,
  loginWithPasskey,
  rememberedPasskey,
} from '../lib/passkeys';
import { buttonClass } from '../components/ui/Button';
import { message } from '../../../src/shared/i18n/messages';

const ENROLL_COMMAND = 'pnpm exec tsx scripts/dashboard-passkey.ts enroll';
const RETRY = buttonClass({ variant: 'secondary', className: 'h-[36px] w-full' });

export default function LoginPage() {
  const session = useSessionContext();
  const location = useLocation();
  const m = useMessage();
  const [failure, setFailure] = useState<PasskeyPresentation | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [remembered, setRemembered] = useState(() => rememberedPasskey());
  const [stale, setStale] = useState(false);
  const target = resolveTarget(location.state, location.search);

  useEffect(() => {
    if (session.authenticated && target.kind === 'site') window.location.replace(target.url);
  }, [session.authenticated, target]);

  if (session.authenticated) {
    return target.kind === 'route' ? <Navigate to={target.to} replace /> : null;
  }

  const onSignedIn = async () => {
    session.clearLogoutFailure?.();
    await session.refresh();
  };

  const onSignIn = async (credentialId: string | undefined) => {
    setSubmitting(true);
    setFailure(null);
    try {
      await loginWithPasskey({ credentialId });
      setStale(false);
      await onSignedIn();
    } catch (err) {
      const presentation = passkeyPresentation(err, 'login');
      if (credentialId && presentation.failure.code === 'passkey_unknown_credential') {
        setStale(true);
        setFailure(null);
      } else {
        setFailure(presentation);
      }
    } finally {
      setRemembered(rememberedPasskey());
      setSubmitting(false);
    }
  };

  const methods = session.methods ?? { passkey: true, totp: false, recovery: false };
  const codes = methods.totp || methods.recovery;
  const useRemembered = !!remembered && !stale;

  return (
    <LoginCard title={m({ key: 'passkeys.login.title', params: {} })}>
      {session.logoutFailure && (
        <div className="pt-[16px]">
          <PasskeyNotice tone="danger" title={m(session.logoutFailure.message)} />
        </div>
      )}
      {session.logoutFailure && !session.error && (
        <button type="button" className={RETRY} onClick={() => void session.refresh()}>
          {m(message('passkeys.retryRead', {}))}
        </button>
      )}
      {session.loading ? (
        <p>{m(message('passkeys.devices.loading', {}))}</p>
      ) : session.error ? (
        <div className="flex flex-col gap-[14px] pt-[8px]">
          <PasskeyNotice tone="danger" title={m(session.error.message)} />
          <button type="button" className={RETRY} onClick={() => void session.refresh()}>
            {m(message('passkeys.retryRead', {}))}
          </button>
        </div>
      ) : !session.configured ? (
        <div className="flex flex-col gap-[16px] pt-[24px]">
          <p className="text-[13px] leading-[18px] text-text-secondary">
            {m({ key: 'passkeys.login.setupIntro', params: {} })}
          </p>
          <SetupCommand command={ENROLL_COMMAND} />
          <p className="text-[13px] leading-[18px] text-text-secondary">
            {m({ key: 'passkeys.login.setupOutro', params: {} })}
          </p>
        </div>
      ) : isTelegramInAppBrowser() ? (
        <div className="flex flex-col pt-[24px]">
          {methods.passkey && <InAppBrowserPanel link={handoffUrl(target)} />}
          {methods.passkey && codes && <OrDivider className="pt-[24px]" />}
          {codes && (
            <div className={methods.passkey ? 'pt-[24px]' : ''}>
              <CodeSignIn methods={methods} recoveryOpen={!methods.totp} onSignedIn={onSignedIn} />
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col">
          {methods.passkey && (
            <div className={useRemembered ? 'flex flex-col gap-[12px] pt-[24px]' : 'flex flex-col gap-[16px] pt-[8px]'}>
              {stale ? (
                <div className="pt-[16px]">
                  <PasskeyNotice
                    tone="accent"
                    title={m(message('passkeys.choice.staleTitle', {}))}
                    detail={m(message('passkeys.choice.staleDetail', {}))}
                  />
                </div>
              ) : (
                !useRemembered && (
                  <p className="text-[13px] leading-[18px] text-text-secondary">
                    {m(message('passkeys.choice.noDefault', {}))}
                  </p>
                )
              )}
              {failure && (
                <PasskeyNotice
                  tone={
                    failure.failure.code === 'passkey_rate_limited' || failure.failure.code === 'passkey_incomplete'
                      ? 'warning'
                      : 'danger'
                  }
                  title={m(failure.failure.message)}
                />
              )}
              {failure?.diagnostic && (
                <details className="break-words text-[13px]">
                  <summary>{m(message('passkeys.sdkDiagnostic', {}))}</summary>
                  <pre className="whitespace-pre-wrap">{failure.diagnostic}</pre>
                </details>
              )}
              <PasskeyButton
                onClick={() => void onSignIn(useRemembered ? remembered : undefined)}
                busy={submitting}
                label={
                  useRemembered
                    ? m({ key: failure ? 'passkeys.login.retry' : 'passkeys.login.submit', params: {} })
                    : m(message('passkeys.choice.choose', {}))
                }
                busyLabel={m({ key: 'passkeys.login.submitting', params: {} })}
              />
              {useRemembered && (
                <div className="flex justify-center">
                  <TextAction
                    label={m(message('passkeys.choice.useOther', {}))}
                    disabled={submitting}
                    onClick={() => void onSignIn(undefined)}
                  />
                </div>
              )}
            </div>
          )}
          {methods.passkey && codes && <OrDivider className="pt-[24px]" />}
          {codes && (
            <div className={methods.passkey ? 'pt-[24px]' : 'pt-[16px]'}>
              <CodeSignIn methods={methods} recoveryOpen={!methods.totp || !useRemembered} onSignedIn={onSignedIn} />
            </div>
          )}
        </div>
      )}
    </LoginCard>
  );
}

type LoginTarget = { kind: 'route'; to: string } | { kind: 'site'; url: string };

function handoffUrl(target: LoginTarget): string {
  const next = target.kind === 'site' ? target.url : target.to === '/' ? null : `/runtime${target.to}`;
  const url = new URL('/runtime/login', window.location.origin);
  if (next) url.searchParams.set('next', next);
  return url.href;
}

function resolveTarget(state: unknown, search: string): LoginTarget {
  const from = (state as { from?: string } | null)?.from;
  const next = sameSitePath(from ? `/runtime${from}` : new URLSearchParams(search).get('next'));
  if (!next) return { kind: 'route', to: '/' };
  if (next === '/runtime' || next.startsWith('/runtime/')) {
    return { kind: 'route', to: next.slice('/runtime'.length) || '/' };
  }
  return { kind: 'site', url: next };
}

/**
 * `next` as a path on this origin, or null. A string prefix test is not
 * enough: browsers read `\` as `/` and drop tabs and newlines inside a URL, so
 * `/\evil.example` or `/<tab>/evil.example` start with a single slash yet
 * navigate to evil.example. Such values are refused outright, and anything
 * else must still resolve to this origin; the parsed form is what gets used.
 * Parsing collapses dot segments, so `/.//evil.example` comes out as
 * `//evil.example`, which `location.replace` reads as another host, and
 * `/runtime//x` would hand the router `//x`. No panel or widget path has an
 * empty segment, so any `//` in the parsed path is refused as well.
 */
function sameSitePath(next: string | null): string | null {
  if (!next || !next.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(next)) return null;
  let url: URL;
  try {
    url = new URL(next, window.location.origin);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin || url.pathname.includes('//')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
