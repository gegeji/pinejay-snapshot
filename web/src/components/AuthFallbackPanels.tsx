import qrcode from 'qrcode-generator';
import { useMemo, useState, type FormEvent } from 'react';

import { useMessage } from '../i18n';
import { loginWithCode, type CodeKind } from '../lib/auth-fallbacks';
import { passkeyPresentation, type PasskeyOperation, type PasskeyPresentation } from '../lib/passkeys';
import { message } from '../../../src/shared/i18n/messages';
import { PasskeyButton, PasskeyNotice } from './PasskeyPanels';
import { buttonClass } from './ui/Button';
import { Dialog, DialogClose, DialogDescription, DialogTitle } from './ui/Dialog';
import { InlineAction } from './ui/InlineAction';
import { TextField } from './ui/TextField';

const FIELD_BUTTON = buttonClass({ variant: 'secondary', className: 'h-[36px] shrink-0 px-[14px]' });

export function OrDivider({ className }: { className?: string }) {
  const m = useMessage();
  return (
    <div className={`flex items-center gap-[12px] ${className ?? ''}`}>
      <div className="h-px grow bg-border-strong" />
      <span className="text-[12px] leading-[16px] text-text-muted">{m(message('passkeys.choice.or', {}))}</span>
      <div className="h-px grow bg-border-strong" />
    </div>
  );
}

export function TextAction({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <InlineAction onClick={onClick} disabled={disabled} className="font-medium">
      {label}
    </InlineAction>
  );
}

export function CodeFailureNotice({ failure }: { failure: PasskeyPresentation }) {
  const m = useMessage();
  const code = failure.failure.code;
  const detail =
    code === 'auth_totp_invalid'
      ? m(message('passkeys.code.totpInvalidDetail', {}))
      : code === 'auth_code_rate_limited'
        ? m(message('passkeys.code.rateLimitedDetail', {}))
        : undefined;
  return (
    <PasskeyNotice
      tone={code === 'auth_code_rate_limited' ? 'accent' : 'danger'}
      title={m(failure.failure.message)}
      detail={detail}
    />
  );
}

function CodeField({
  kind,
  submitLabel,
  busy,
  onSubmit,
}: {
  kind: CodeKind;
  submitLabel: string;
  busy: boolean;
  onSubmit: (code: string) => void;
}) {
  const m = useMessage();
  const [value, setValue] = useState('');
  const totp = kind === 'totp';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) onSubmit(value);
  };
  return (
    <form className="flex flex-col gap-[8px]" onSubmit={submit}>
      <label className="flex flex-col gap-[8px]">
        <span className="text-[13px] leading-[18px] text-text-secondary">
          {m(message(totp ? 'passkeys.code.totpLabel' : 'passkeys.code.recoveryLabel', {}))}
        </span>
        <span className="flex items-center gap-[8px]">
          <TextField
            wrapperClassName="h-[36px] min-w-0 grow"
            className={totp ? undefined : 'font-mono'}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder={m(message(totp ? 'passkeys.code.totpPlaceholder' : 'passkeys.code.recoveryPlaceholder', {}))}
            inputMode={totp ? 'numeric' : 'text'}
            autoComplete={totp ? 'one-time-code' : 'off'}
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={totp ? 8 : 40}
          />
          <button type="submit" disabled={busy || !value.trim()} className={FIELD_BUTTON}>
            {submitLabel}
          </button>
        </span>
      </label>
    </form>
  );
}

export function CodeSignIn({
  methods,
  reauth,
  recoveryOpen: initiallyOpen,
  onSignedIn,
}: {
  methods: { totp: boolean; recovery: boolean };
  reauth?: boolean;
  recoveryOpen?: boolean;
  onSignedIn: () => Promise<void> | void;
}) {
  const m = useMessage();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<PasskeyPresentation | null>(null);
  const [recoveryOpen, setRecoveryOpen] = useState(initiallyOpen ?? !methods.totp);
  if (!methods.totp && !methods.recovery) return null;

  const run = async (kind: CodeKind, code: string) => {
    setBusy(true);
    setFailure(null);
    try {
      await loginWithCode(kind, code);
      await onSignedIn();
    } catch (err) {
      setFailure(passkeyPresentation(err, 'codeLogin'));
    } finally {
      setBusy(false);
    }
  };
  const verify = m(message('passkeys.reauth.submit', {}));

  return (
    <div className="flex flex-col gap-[8px]">
      {failure && <CodeFailureNotice failure={failure} />}
      {methods.totp && (
        <CodeField
          kind="totp"
          busy={busy}
          submitLabel={reauth ? verify : m(message('passkeys.code.totpSubmit', {}))}
          onSubmit={(code) => void run('totp', code)}
        />
      )}
      {methods.recovery &&
        (recoveryOpen ? (
          <div className="flex flex-col gap-[12px]">
            <CodeField
              kind="recovery"
              busy={busy}
              submitLabel={reauth ? verify : m(message('passkeys.code.recoverySubmit', {}))}
              onSubmit={(code) => void run('recovery', code)}
            />
            <p className="text-[12px] leading-[16px] text-text-muted">{m(message('passkeys.code.recoveryNote', {}))}</p>
          </div>
        ) : (
          <div className="flex justify-center pt-[4px]">
            <TextAction label={m(message('passkeys.code.recoveryToggle', {}))} onClick={() => setRecoveryOpen(true)} />
          </div>
        ))}
    </div>
  );
}

export function QrCode({ value, label }: { value: string; label: string }) {
  const path = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(value);
    qr.make();
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row += 1)
      for (let col = 0; col < count; col += 1) if (qr.isDark(row, col)) d += `M${col + 4} ${row + 4}h1v1h-1z`;
    return { d, size: count + 8 };
  }, [value]);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${path.size} ${path.size}`}
      className="size-[160px] shrink-0 rounded-sm border border-border-strong bg-white"
      shapeRendering="crispEdges"
    >
      <path d={path.d} fill="#000" />
    </svg>
  );
}

export function ReauthPanel({
  methods,
  operation,
  onPasskey,
  onVerified,
  onCancel,
}: {
  methods: { passkey: boolean; totp: boolean; recovery: boolean };
  operation?: PasskeyOperation;
  onPasskey: () => Promise<void>;
  onVerified: () => void;
  onCancel: () => void;
}) {
  const m = useMessage();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<PasskeyPresentation | null>(null);
  const [code, setCode] = useState<CodeKind | null>(null);
  return (
    <Dialog onClose={onCancel} placement="sheet" popupData={{ 'data-reauth': '' }} className="gap-0">
      <DialogTitle>{m(message('passkeys.reauth.title', {}))}</DialogTitle>
      <DialogDescription className="pt-[4px]">
        {m(message(operation === 'regenerate' ? 'passkeys.reauth.bodyRegenerate' : 'passkeys.reauth.body', {}))}
      </DialogDescription>
      {failure && (
        <div className="pt-[16px]">
          <PasskeyNotice
            tone={failure.failure.code === 'passkey_incomplete' ? 'accent' : 'danger'}
            title={m(failure.failure.message)}
          />
        </div>
      )}
      <div className="flex flex-col gap-[8px] pt-[16px]">
        {methods.passkey && (
          <PasskeyButton
            busy={busy}
            label={m(message('passkeys.reauth.passkey', {}))}
            busyLabel={m(message('passkeys.login.submitting', {}))}
            onClick={() => {
              setBusy(true);
              setFailure(null);
              onPasskey()
                .then(onVerified, (err: unknown) => setFailure(passkeyPresentation(err, 'login')))
                .finally(() => setBusy(false));
            }}
          />
        )}
        {code ? (
          <CodeSignIn
            methods={{ totp: code === 'totp', recovery: code === 'recovery' }}
            reauth
            recoveryOpen
            onSignedIn={onVerified}
          />
        ) : (
          <>
            {methods.totp && (
              <button
                type="button"
                className={buttonClass({ variant: 'secondary', className: 'h-[40px] w-full' })}
                onClick={() => setCode('totp')}
              >
                {m(message('passkeys.reauth.useTotp', {}))}
              </button>
            )}
            {methods.recovery && (
              <button
                type="button"
                className={buttonClass({ variant: 'secondary', className: 'h-[40px] w-full' })}
                onClick={() => setCode('recovery')}
              >
                {m(message('passkeys.code.recoveryToggle', {}))}
              </button>
            )}
          </>
        )}
      </div>
      <div className="flex justify-end pt-[12px]">
        <DialogClose className={buttonClass({ variant: 'ghost' })}>
          {m(message('passkeys.reauth.cancel', {}))}
        </DialogClose>
      </div>
    </Dialog>
  );
}
