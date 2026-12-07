import { useState, type ReactNode } from 'react';
import { useMessage } from '../i18n';
import { safariUrlFor } from '../lib/passkeys';
import { LanguageSelect } from './ui/LanguageSelect';
import { buttonClass } from './ui/Button';
import { Notice } from './ui/Notice';

// The brand mark (assets/pinejay-logo.png) at 128px, made with `sips -Z 128`; Vite emits it as a hashed asset.
const pinejayLogo = new URL('../assets/pinejay-logo-128.png', import.meta.url).href;

export function LoginCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="relative flex min-h-dvh items-center justify-center bg-canvas px-[16px] text-text">
      <LanguageSelect className="absolute right-[16px] top-[16px]" />
      <div className="flex w-full max-w-[410px] flex-col rounded-md border border-border bg-surface p-[24px] md:p-[32px]">
        <img src={pinejayLogo} alt="" className="size-[40px] shrink-0 rounded-xs" />
        <h1 className="pt-[20px] text-[25px] font-semibold leading-[30px] tracking-[-0.018em] text-text">{title}</h1>
        {children}
      </div>
    </div>
  );
}

export function SetupCommand({ command }: { command: string }) {
  return (
    <pre className="whitespace-pre-wrap rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[10px] font-mono text-[12px] leading-[18px] text-text [overflow-wrap:anywhere]">
      {command}
    </pre>
  );
}

const NOTICE_TONE = { danger: 'error', warning: 'warn', accent: 'info' } as const;

export function PasskeyNotice({
  tone,
  title,
  detail,
}: {
  tone: 'danger' | 'warning' | 'accent';
  title: string;
  detail?: string;
}) {
  return (
    <Notice tone={NOTICE_TONE[tone]} role="alert" title={title}>
      {detail}
    </Notice>
  );
}

export function InAppBrowserPanel({ link }: { link: string }) {
  const m = useMessage();
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const safariUrl = safariUrlFor(link);
  const copyLabel = {
    idle: m({ key: 'passkeys.inApp.copyLink', params: {} }),
    copied: m({ key: 'passkeys.inApp.copied', params: {} }),
    failed: m({ key: 'passkeys.inApp.copyFailed', params: {} }),
  }[copy];

  return (
    <div className="flex flex-col gap-[14px]">
      <PasskeyNotice
        tone="warning"
        title={m({ key: 'passkeys.inApp.title', params: {} })}
        detail={m({ key: safariUrl ? 'passkeys.inApp.detailIos' : 'passkeys.inApp.detailOther', params: {} })}
      />
      {safariUrl && (
        <a href={safariUrl} className={buttonClass({ variant: 'primary', className: 'h-[40px] w-full' })}>
          {m({ key: 'passkeys.inApp.openInSafari', params: {} })}
        </a>
      )}
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(link);
            setCopy('copied');
          } catch {
            setCopy('failed');
          }
        }}
        className={buttonClass({ variant: 'secondary', className: 'h-[36px] w-full' })}
      >
        {copyLabel}
      </button>
      {safariUrl && (
        <p className="text-[13px] leading-[18px] text-text-secondary">
          {m({ key: 'passkeys.inApp.safariFallback', params: {} })}
        </p>
      )}
    </div>
  );
}

function PasskeyIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      aria-hidden
    >
      <circle cx="12" cy="12" r="2.6" />
      <path d="M12 5.4a6.6 6.6 0 0 1 6.6 6.6" />
      <path d="M12 18.6A6.6 6.6 0 0 1 5.4 12" />
    </svg>
  );
}

export function PasskeyButton({
  onClick,
  busy,
  label,
  busyLabel,
  disabled,
}: {
  onClick: () => void;
  busy: boolean;
  label: string;
  busyLabel: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy || disabled}
      className={buttonClass({ variant: 'primary', className: 'h-[40px] w-full gap-[8px]' })}
    >
      {!busy && <PasskeyIcon />}
      {busy ? busyLabel : label}
    </button>
  );
}
