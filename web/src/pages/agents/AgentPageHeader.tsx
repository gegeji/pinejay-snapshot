import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, Info, PanelRight } from 'lucide-react';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { buttonClass } from '../../components/ui/Button';

export type HeaderTone = 'positive' | 'danger' | 'info' | 'idle';

export function ToneDot({ tone, className }: { tone: HeaderTone; className?: string }) {
  return (
    <span
      aria-hidden
      data-dot={tone}
      className={cn(
        'size-[8px] shrink-0 rounded-full',
        tone === 'positive' && 'bg-positive',
        tone === 'danger' && 'bg-danger',
        tone === 'info' && 'bg-info',
        tone === 'idle' && 'border-[1.5px] border-idle',
        className,
      )}
    />
  );
}

export function HeaderStatus({ tone, children }: { tone: HeaderTone; children: ReactNode }) {
  return (
    <span
      className="flex min-w-0 items-center gap-[6px] text-[13px] leading-[18px] text-text-secondary"
      data-header-status={tone}
    >
      <ToneDot tone={tone} />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

export function InfoToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const m = useMessage();
  const label = m({ key: 'agents.info.button', params: {} });
  return (
    <>
      <button
        type="button"
        aria-pressed={open}
        onClick={onToggle}
        data-info-toggle
        className={cn(
          buttonClass({ variant: 'secondary', className: 'max-md:hidden' }),
          open && '!border-action-border !bg-accent-soft',
        )}
      >
        <PanelRight size={14} aria-hidden className="text-text-secondary" />
        {label}
      </button>
      <button
        type="button"
        aria-pressed={open}
        aria-label={label}
        onClick={onToggle}
        className={buttonClass({ variant: 'secondary', icon: true, className: 'md:hidden' })}
      >
        <Info size={16} aria-hidden className="text-text-secondary" />
      </button>
    </>
  );
}

export function AgentPageHeader({
  above,
  title,
  note,
  status,
  actions,
  info,
  narrowBack,
}: {
  above: ReactNode;
  title: string;
  note?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  info?: ReactNode;
  narrowBack: string;
}) {
  const m = useMessage();
  return (
    <>
      <header
        className="flex items-center gap-[8px] border-b border-border bg-canvas pb-[10px] pl-[8px] pr-[12px] pt-[12px] md:gap-[16px] md:pb-[14px] md:pl-[32px] md:pr-[32px] md:pt-[16px]"
        data-agent-page-header
      >
        <Link
          to={narrowBack}
          aria-label={m({ key: 'agents.back', params: {} })}
          className="focus-ring flex size-[32px] shrink-0 items-center justify-center rounded-sm text-text-secondary outline-none hover:bg-hover md:hidden"
        >
          <ChevronLeft size={16} strokeWidth={2.2} aria-hidden />
        </Link>
        <div className="flex min-w-0 flex-1 flex-col md:gap-[2px]">
          <div className="text-[12px] leading-[16px] text-text-muted">{above}</div>
          <div className="flex min-w-0 items-baseline gap-[8px] md:gap-[10px]">
            <h1 className="min-w-0 truncate text-[17px] font-semibold leading-[24px] text-text">{title}</h1>
            {note ? <span className="shrink-0 text-[13px] leading-[18px] text-text-muted">{note}</span> : null}
          </div>
        </div>
        {status ? <div className="max-md:hidden">{status}</div> : null}
        {actions}
        {info}
      </header>
      {status ? (
        <div className="flex items-center border-b border-border px-[16px] py-[8px] md:hidden">{status}</div>
      ) : null}
    </>
  );
}

export function BackLine({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className="focus-ring inline-flex items-center gap-[4px] rounded-xs text-[12px] leading-[16px] text-text-muted outline-none hover:text-text"
    >
      <ChevronLeft size={12} strokeWidth={2.4} aria-hidden />
      {children}
    </Link>
  );
}
