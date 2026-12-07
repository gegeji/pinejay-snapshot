import { useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useMessage } from '../i18n';
import { useSessionContext } from '../lib/session-context';
import { InAppBrowserPanel, LoginCard, PasskeyButton, PasskeyNotice, SetupCommand } from '../components/PasskeyPanels';
import {
  passkeyPresentation,
  type PasskeyPresentation,
  isTelegramInAppBrowser,
  registerPasskey,
} from '../lib/passkeys';
import { buttonClass } from '../components/ui/Button';
import { TextField } from '../components/ui/TextField';
import { message } from '../../../src/shared/i18n/messages';

const ENROLL_COMMAND = 'pnpm exec tsx scripts/dashboard-passkey.ts enroll';

let capturedCode: string | null = null;

function captureEnrollCode(hash: string): string {
  if (capturedCode === null) capturedCode = hash.replace(/^#/, '').trim();
  return capturedCode;
}

export function resetCapturedEnrollCode(): void {
  capturedCode = null;
}

export default function PasskeyEnrollPage() {
  const session = useSessionContext();
  const m = useMessage();
  const location = useLocation();
  const navigate = useNavigate();
  const [code] = useState(() => captureEnrollCode(location.hash));
  const [deviceLabel, setDeviceLabel] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<PasskeyPresentation | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (location.hash) navigate({ pathname: location.pathname, search: location.search }, { replace: true });
  }, [location.hash, location.pathname, location.search, navigate]);

  if (done && session.authenticated) return <Navigate to="/" replace />;

  const onRegister = async () => {
    setSubmitting(true);
    setFailure(null);
    try {
      await registerPasskey({ enrollCode: code, deviceLabel });
      setDone(true);
      session.clearLogoutFailure?.();
      await session.refresh();
    } catch (err) {
      setFailure(passkeyPresentation(err, 'register'));
    } finally {
      setSubmitting(false);
    }
  };

  const unusable = !code || failure?.failure.code === 'passkey_invalid_enroll_code';
  const inApp = isTelegramInAppBrowser();

  return (
    <LoginCard title={m({ key: 'passkeys.enroll.title', params: {} })}>
      <div className="flex flex-col gap-[16px] pt-[8px]">
        <p className="text-[13px] leading-[18px] text-text-secondary">
          {m({ key: 'passkeys.enroll.subtitle', params: {} })}
        </p>

        {!code && (
          <PasskeyNotice
            tone="danger"
            title={m({ key: 'passkeys.enroll.missingCode', params: {} })}
            detail={m({ key: 'passkeys.enroll.missingCodeDetail', params: {} })}
          />
        )}
        {failure && <PasskeyNotice tone="danger" title={m(failure.failure.message)} />}
        {failure?.diagnostic && (
          <details className="break-words text-[13px]">
            <summary>{m(message('passkeys.sdkDiagnostic', {}))}</summary>
            <pre className="whitespace-pre-wrap">{failure.diagnostic}</pre>
          </details>
        )}
        {done && session.error && (
          <>
            <PasskeyNotice tone="danger" title={m(session.error.message)} />
            <button
              type="button"
              className={buttonClass({ variant: 'secondary', className: 'h-[36px] w-full' })}
              onClick={() => void session.refresh()}
            >
              {m(message('passkeys.retryRead', {}))}
            </button>
          </>
        )}
        {unusable && <SetupCommand command={ENROLL_COMMAND} />}

        {!unusable && inApp && (
          <InAppBrowserPanel
            link={`${window.location.origin}${window.location.pathname}${window.location.search}#${code}`}
          />
        )}

        {!unusable && !inApp && (
          <>
            <label className="flex flex-col gap-[6px]">
              <span className="text-[13px] leading-[18px] text-text-secondary">
                {m({ key: 'passkeys.enroll.deviceLabel', params: {} })}
              </span>
              <TextField
                wrapperClassName="h-[36px]"
                type="text"
                name="deviceLabel"
                placeholder={m({ key: 'passkeys.enroll.deviceLabelPlaceholder', params: {} })}
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                autoFocus
              />
            </label>
            {!done && (
              <PasskeyButton
                onClick={() => void onRegister()}
                busy={submitting}
                label={m({ key: 'passkeys.enroll.submit', params: {} })}
                busyLabel={m({ key: 'passkeys.enroll.submitting', params: {} })}
              />
            )}
            <p className="text-[13px] leading-[18px] text-text-secondary">
              {done
                ? m({ key: 'passkeys.enroll.done', params: {} })
                : m({ key: 'passkeys.enroll.linkValid', params: {} })}
            </p>
          </>
        )}
      </div>
    </LoginCard>
  );
}
